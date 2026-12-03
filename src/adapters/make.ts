/**
 * Make adapter. All Make knowledge lives here.
 *
 * Make differs from n8n in three ways that matter, and all three are absorbed
 * here so the checks never learn about them:
 *  1. The flow is a nested tree (routes, branches, onerror), not a flat node
 *     list plus a connections map. We flatten it and synthesise the edges.
 *  2. Filters sit on the LINK, not in a module. They become edge gates.
 *  3. Scheduling sits outside the blueprint, next to it. Present in a template
 *     export and in the API's whole response, absent from a bare blueprint —
 *     so we say which we got.
 */

import type {
  Cadence,
  CredentialRef,
  Split,
  Workflow,
  WorkflowEdge,
  WorkflowNode,
  NodeRole,
  WriteKind,
  ZeroEmit,
} from '../core/model.js';
import { guessAuthKind, resolveProvider } from '../core/providers.js';

/** First match wins, so sending comes first: 'slack:CreateMessage' is a message, not a new record. */
const WRITE_VERBS: Array<[RegExp, WriteKind]> = [
  [/:send|sendmessage|:createa?message|:createatweet|:createpost|:post|:share(image|text|video|article|link)/i, 'send'],
  [/:add(row|record|item)?|:append|:insert/i, 'append'],
  [/:create|:copy|:publish/i, 'create'],
  [/:update|:edit|:move|:set[a-z]*field/i, 'update'],
  [/:upsert|:addupdate/i, 'upsert'],
  [/:delete|:remove|:clear/i, 'delete'],
  [/:uploadfile|:upload/i, 'create'],
];

/** These hand over however many results there are, none included. */
const SEARCH = /:(search|list|watch|iterate|filterrows)|searchquery/i;

/**
 * A "get" fetches the one thing it is pointed at, unless it asks for several:
 * 'getSheetContent' and 'selectRows' can come back empty, 'getAFile' cannot.
 * Case matters: it is how the article in 'getAnOutput' is told from 'getAll'.
 */
const READ_VERB = /:(?:[Gg]et|[Rr]etrieve|[Rr]ead|[Ss]elect)([A-Za-z0-9]*)$/;
const ONE = /^An?[A-Z]/;
const SEVERAL = /(?:[^su]s\d*|[Cc]ontent|UserMedia)$/;

/** Make's older module ids put a prefix on the verb: 'airtable:ActionCreateRecord' creates a record. */
const ACTION_PREFIX = /:[Aa]ction(?:-|(?=[A-Z]))/;

/**
 * Modules that only reshape what the scenario already holds, or ask a model to
 * write something. Neither stores nor sends anything.
 */
const WRITES_NOTHING =
  /^(builtin|flow|util|json|xml|csv|regexp|markdown|openai[a-z0-9-]*|anthropic[a-z0-9-]*|gemini-ai|google-gemini[a-z-]*|google-vertex-ai|perplexity-ai|open-router|openrouter|mistral[a-z-]*|cohere[a-z-]*|deepseek[a-z-]*|groq[a-z-]*|xai|ai-local-agent|make-ai-[a-z-]*):/i;

/** What a raw request does is in its method, not its id: 'ActionSendData' is also how a page is fetched. */
const RAW_REQUEST = /^http:|:make[a-z]*apicall$/i;

function moduleApp(module: string): string {
  return (module.split(':')[0] ?? module).replace(/-/g, ' ');
}

/** 'google-sheets:addRow' -> 'Add Row (google sheets)'. Modules are often unnamed. */
function prettyLabel(module: string): string {
  const [app, action] = module.split(':');
  if (!action) return module;
  const words = action
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());
  return `${words} (${(app ?? '').replace(/-/g, ' ')})`;
}

type Classified = { role: NodeRole; writeKind?: WriteKind; writeTarget?: string; zeroEmit: ZeroEmit | null };

/** Parsers and lookups that can leave the steps after them with no bundle, though their names do not say search. */
function emptyHanded(module: string, m: any): Classified | null {
  const may = (cause: string, certainty: ZeroEmit['certainty']): Classified => ({
    role: 'transform',
    zeroEmit: { cause, certainty },
  });
  if (/^csv:parsecsv$/i.test(module)) return may('The CSV can have no rows, so nothing downstream runs.', 'structural');
  // The text parser says so itself, in a setting the export carries.
  if (/^regexp:/i.test(module) && m.parameters?.continueWhenNoRes === false) {
    return may('The pattern can match nothing, and the parser is set to stop there.', 'structural');
  }
  if (/^datastore:(action)?getrecord$/i.test(module)) {
    return { role: 'read', zeroEmit: { cause: 'The data store may have no record for that key.', certainty: 'possible' } };
  }
  return null;
}

function classify(m: any): Classified {
  const module: string = String(m.module ?? '');
  const verb = module.replace(ACTION_PREFIX, ':');
  const lower = verb.toLowerCase();

  // A router hands every bundle to every route; what stops one is the filter on
  // the route. `readSplit` covers the exception, a fallback route.
  if (/^builtin:basicrouter/i.test(module)) return { role: 'gate', zeroEmit: null };
  if (/^builtin:basicifelse/i.test(module)) {
    return { role: 'gate', zeroEmit: { cause: 'The condition can be false for every bundle.', certainty: 'structural' } };
  }
  if (/^builtin:basic(feeder|iterator)|:iterate/i.test(module)) {
    return { role: 'loop', zeroEmit: { cause: 'The array being iterated can be empty, so nothing downstream runs.', certainty: 'structural' } };
  }
  if (/^builtin:basicaggregator|:aggregate/i.test(module)) return { role: 'transform', zeroEmit: null };

  // A watch* module at the head of a flow is the trigger.
  if (/^[a-z0-9-]+:(watch|trigger(watch|new))/i.test(module) || /gateway:customwebhook/i.test(module)) {
    return { role: 'trigger', zeroEmit: null };
  }

  const empty = emptyHanded(module, m);
  if (empty) return empty;

  if (WRITES_NOTHING.test(module)) return { role: 'other', zeroEmit: null };

  if (RAW_REQUEST.test(module)) {
    return /^(post|put|patch)$/i.test(String(m.mapper?.method))
      ? { role: 'write', writeKind: 'send', writeTarget: 'an API', zeroEmit: null }
      : { role: 'other', zeroEmit: null };
  }

  for (const [re, kind] of WRITE_VERBS) {
    if (re.test(lower)) {
      return { role: 'write', writeKind: kind, writeTarget: moduleApp(module), zeroEmit: null };
    }
  }

  const read = READ_VERB.exec(verb)?.[1];
  if (SEARCH.test(lower) || (read !== undefined && !ONE.test(read) && SEVERAL.test(read))) {
    return {
      role: 'read',
      zeroEmit: { cause: `The ${moduleApp(module)} search can return no bundles.`, certainty: 'structural' },
    };
  }

  return { role: read === undefined ? 'other' : 'read', zeroEmit: null };
}

/** Connections hide in two places depending on how the blueprint was produced. */
function readConnections(m: any): CredentialRef[] {
  const out: CredentialRef[] = [];
  const restore = m?.metadata?.restore?.parameters?.__IMTCONN__;
  if (restore) {
    const slug = restore?.data?.connection;
    const rawType = slug ? `account:${slug}` : 'account:unknown';
    out.push({
      rawType,
      providerId: resolveProvider(rawType, 'make')?.id ?? null,
      authKind: guessAuthKind(rawType),
      label: typeof restore.label === 'string' ? restore.label : undefined,
    });
  }
  for (const p of m?.metadata?.parameters ?? []) {
    if (p?.name === '__IMTCONN__' && typeof p.type === 'string') {
      if (out.some((c) => c.rawType === p.type)) continue;
      out.push({
        rawType: p.type,
        providerId: resolveProvider(p.type, 'make')?.id ?? null,
        authKind: guessAuthKind(p.type),
      });
    }
  }
  return out;
}

/**
 * A filter on the link into a module. One with an empty condition list is only a
 * label on the link, and stops nothing.
 */
function readFilter(m: any): WorkflowEdge['gate'] {
  const filter = m?.filter;
  if (!filter) return null;
  if (Array.isArray(filter.conditions) && filter.conditions.flat().length === 0) return null;
  const name = String(filter.name ?? '').trim();
  return { label: name, cause: `${name ? `The filter "${name}"` : 'An unnamed filter'} can match nothing.` };
}

/** The route a router sends what no other route took, named by position in `parameters.else`. */
function fallbackRoute(m: any): number | null {
  const index = m?.parameters?.else;
  return /^builtin:basicrouter/i.test(String(m?.module)) && m.routes?.[index] ? Number(index) : null;
}

/**
 * An if-else, or a router with a fallback route, deals bundles between its
 * outputs. Every other step, a plain router included, feeds all of them.
 */
function readSplit(m: any): { split: Split; zeroEmit: ZeroEmit } | null {
  const fallback = fallbackRoute(m);
  if (fallback !== null) {
    const outputs: number[] = m.routes.map((_: unknown, i: number) => i);
    const cause = 'Every bundle can take another route, leaving nothing for the fallback route.';
    // A fallback route with conditions of its own can turn bundles away too.
    const filtered = readFilter(m.routes[fallback].flow?.[0]) !== null;
    return {
      split: {
        everyItemTakes: filtered ? null : outputs,
        emptyOutput: Object.fromEntries(outputs.map((o) => [o, o === fallback ? cause : null])),
      },
      zeroEmit: { cause, certainty: 'structural' },
    };
  }

  if (!/^builtin:basicifelse/i.test(String(m?.module))) return null;
  const branches: any[] = m.branches ?? [];
  const live = branches.map((b, i) => ({ b, i })).filter(({ b }) => b.disabled !== true);
  const condition = 'The condition can be false for every bundle.';
  return {
    split: {
      everyItemTakes: live.some(({ b }) => b.type === 'else') ? live.map(({ i }) => i) : null,
      emptyOutput: Object.fromEntries(
        branches.map((b, i) => [
          i,
          b.type === 'else' ? 'Every bundle can meet a condition, leaving nothing for the else branch.' : condition,
        ]),
      ),
    },
    zeroEmit: { cause: condition, certainty: 'structural' },
  };
}

interface Flat {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/** Where an if-else branch that carries on leaves off: what its merge module picks up. */
interface BranchEnd {
  from: string;
  channel: string;
  output: number;
  branch: number;
}

/** Walk the nested flow, emitting nodes and the edges implied by sequence. */
function flatten(flow: any[], prevId: string | null, acc: Flat, channel = 'main', output = 0): string | null {
  let last = prevId;
  let merging: BranchEnd[] = [];
  for (const m of flow ?? []) {
    const id = String(m.id ?? `${acc.nodes.length}`);
    const c = classify(m);
    const routing = readSplit(m);
    const label = m?.metadata?.designer?.name || prettyLabel(String(m.module ?? id));

    acc.nodes.push({
      id,
      label,
      platformType: String(m.module ?? ''),
      role: c.role,
      writeKind: c.writeKind,
      writeTarget: c.writeTarget,
      zeroEmit: routing?.zeroEmit ?? c.zeroEmit,
      split: routing?.split,
      credentials: readConnections(m),
      errorHandling: {
        hasErrorBranch: Array.isArray(m.onerror) && m.onerror.length > 0,
        retries: false,
        continueOnFail: false,
        alwaysOutputData: false,
      },
      disabled: m.disabled === true,
    });

    if (last) {
      acc.edges.push({ from: last, to: id, channel, output, gate: readFilter(m) });
      channel = 'main';
      output = 0;
    }
    if (/^builtin:basicmerge/i.test(String(m.module))) {
      for (const end of merging) {
        // The merge can filter each branch on its way in.
        const gate = readFilter({ filter: m.filters?.[end.branch] });
        acc.edges.push({ from: end.from, to: id, channel: end.channel, output: end.output, gate });
      }
    }
    merging = [];

    const fallback = fallbackRoute(m);
    (m.routes ?? []).forEach((route: any, i: number) => {
      // Only a fallback with no conditions of its own is a catch-all 'else'.
      const catchAll = i === fallback && !readFilter(route.flow?.[0]);
      flatten(route.flow ?? [], id, acc, catchAll ? 'else' : 'route', i);
    });
    (m.branches ?? []).forEach((branch: any, i: number) => {
      const side = branch.type === 'else' ? 'else' : 'branch';
      const end = flatten(branch.flow ?? [], id, acc, side, i);
      if (branch.merge !== true || branch.disabled === true || end === null) return;
      // An empty branch runs straight from the if-else into the merge.
      merging.push(
        end === id
          ? { from: id, channel: side, output: i, branch: i }
          : { from: end, channel: 'main', output: 0, branch: i },
      );
    });
    for (const handler of m.onerror ?? []) {
      const hFlow = Array.isArray(handler?.flow) ? handler.flow : [handler];
      flatten(hFlow, id, acc, 'error');
    }

    // A router or if/else hands off through its branches, not in sequence.
    if ((m.routes ?? []).length || (m.branches ?? []).length) last = null;
    else last = id;
  }
  return last;
}

/**
 * Make's API answers GET /scenarios/{id}/blueprint one level down:
 * `{ code, response: { blueprint, scheduling } }`. Taken as it comes, so a
 * caller can pass that body without unwrapping it, and keeps its schedule.
 */
function unwrapApiResponse(raw: any): any {
  const inner = raw?.response;
  return inner && typeof inner === 'object' && Array.isArray(inner.blueprint?.flow) ? inner : raw;
}

export function isMakeBlueprint(input: any): boolean {
  if (!input || typeof input !== 'object') return false;
  const raw = unwrapApiResponse(input);
  if (Array.isArray(raw.flow)) return true;
  if (raw.blueprint && Array.isArray(raw.blueprint.flow)) return true;
  return false;
}

export function parseMake(input: any): Workflow {
  const raw = unwrapApiResponse(input);
  const bp = raw.blueprint ?? raw;
  const parseNotes: string[] = [];
  const acc: Flat = { nodes: [], edges: [] };
  flatten(bp.flow ?? [], null, acc);

  const scenarioMeta = bp?.metadata?.scenario ?? {};
  const scheduling = raw.scheduling ?? bp.scheduling ?? null;

  let cadence: Cadence;
  if (scheduling && typeof scheduling.interval === 'number') {
    cadence = {
      kind: 'schedule',
      description:
        scheduling.interval >= 3600
          ? `every ${Math.round(scheduling.interval / 3600)} hour${scheduling.interval >= 7200 ? 's' : ''}`
          : `every ${Math.round(scheduling.interval / 60)} minute${scheduling.interval >= 120 ? 's' : ''}`,
      intervalSeconds: scheduling.interval,
      expectedIntervalKnown: true,
    };
  } else if (bp?.metadata?.instant === true) {
    cadence = { kind: 'event', description: 'an instant trigger (webhook)', intervalSeconds: null, expectedIntervalKnown: false };
  } else {
    cadence = { kind: 'unknown', description: 'no scheduling in this export', intervalSeconds: null, expectedIntervalKnown: false };
    parseNotes.push(
      'This blueprint carries no scheduling block. Blueprints fetched from the Make API contain the flow only — the schedule lives on the scenario. Export from the scenario menu to include it.',
    );
  }

  const withConnections = acc.nodes.filter((n) => n.credentials.length > 0).length;
  if (acc.nodes.length > 0 && withConnections === 0) {
    parseNotes.push(
      'No connection data in this blueprint, so the credential check found nothing to look at. Published templates have connections stripped out; your own scenario export will have them.',
    );
  }

  const triggerIds = acc.nodes.filter((n) => n.role === 'trigger').map((n) => n.id);
  if (triggerIds.length === 0 && acc.nodes.length > 0) triggerIds.push(acc.nodes[0].id);

  return {
    platform: 'make',
    // A published template carries its name under `controller`, not on the blueprint.
    name: String(raw.name ?? bp.name ?? raw.controller?.name ?? 'Untitled scenario'),
    nodes: acc.nodes,
    edges: acc.edges,
    triggerIds,
    cadence,
    errorPolicy: {
      workflowLevelHandler: acc.nodes.some((n) => n.errorHandling.hasErrorBranch),
      storesFailedRuns: typeof scenarioMeta.dlq === 'boolean' ? scenarioMeta.dlq : null,
      maxErrors: typeof scenarioMeta.maxErrors === 'number' ? scenarioMeta.maxErrors : null,
      notes: [],
    },
    parseNotes,
  };
}
