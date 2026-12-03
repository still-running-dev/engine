/**
 * n8n adapter. All n8n knowledge lives here and nowhere else.
 *
 * Classification tables below were originally ordered against a snapshot of
 * the public template library that was not kept, and will be re-validated
 * against the rebuilt corpus (see scripts/corpus/ once it exists).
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

const TRIGGER_HINTS = [
  'trigger',
  'webhook',
  'cron',
  'interval',
  'formtrigger',
  'chattrigger',
  'localfiletrigger',
];

/** Nodes that produce writes. Keyed by short type; value maps operation -> kind. */
const WRITE_OPS: Record<string, Record<string, WriteKind> | WriteKind> = {
  googleSheets: { append: 'append', update: 'update', appendOrUpdate: 'upsert', delete: 'delete' },
  airtable: { create: 'create', update: 'update', upsert: 'upsert', append: 'append', deleteRecord: 'delete' },
  notion: { create: 'create', update: 'update', append: 'append' },
  supabase: { create: 'create', update: 'update', upsert: 'upsert' },
  mongoDb: { insert: 'create', update: 'update', upsert: 'upsert' },
  redis: { set: 'update' },
  telegram: 'send',
  slack: 'send',
  gmail: { send: 'send', reply: 'send', sendAndWait: 'send' },
  emailSend: 'send',
  whatsApp: 'send',
  discord: 'send',
  twilio: 'send',
  microsoftOutlook: { send: 'send', reply: 'send', sendAndWait: 'send', sendMessage: 'send' },
  microsoftTeams: { post: 'send', reply: 'send', sendAndWait: 'send', sendMessage: 'send', create: 'create', update: 'update' },
  sendGrid: { send: 'send', create: 'create', upsert: 'upsert', delete: 'delete' },
  sendInBlue: { send: 'send', sendTemplate: 'send', create: 'create', upsert: 'upsert', update: 'update', delete: 'delete' },
  mailgun: 'send',
  mailjet: 'send',
  awsSes: 'send',
  awsSns: 'send',
  mattermost: 'send',
  googleChat: 'send',
  rocketchat: 'send',
  matrix: 'send',
  pushover: 'send',
  signl4: 'send',
  messageBird: 'send',
  vonage: 'send',
  plivo: 'send',
  mocean: 'send',
  msg91: 'send',
  hubspot: { create: 'create', upsert: 'upsert', update: 'update' },
  pipedrive: { create: 'create', update: 'update' },
  salesforce: { create: 'create', upsert: 'upsert', update: 'update' },
  wordpress: { create: 'create', update: 'update' },
  googleDrive: { upload: 'create', createFromText: 'create', copy: 'create' },
  readWriteFile: { write: 'create' },
  googleCalendar: { create: 'create', update: 'update' },
  clickUp: { create: 'create', update: 'update' },
  trello: { create: 'create', update: 'update' },
  monday: { create: 'create', update: 'update' },
  jira: { create: 'create', update: 'update' },
  baserow: { create: 'create', update: 'update' },
  nocoDb: { create: 'create', update: 'update' },
};

const WRITE_TARGETS: Record<string, string> = {
  googleSheets: 'Google Sheets',
  airtable: 'Airtable',
  notion: 'Notion',
  supabase: 'Supabase',
  mongoDb: 'MongoDB',
  postgres: 'Postgres',
  mySql: 'MySQL',
  hubspot: 'HubSpot',
  salesforce: 'Salesforce',
  slack: 'Slack',
  telegram: 'Telegram',
  gmail: 'Gmail',
  whatsApp: 'WhatsApp',
  microsoftOutlook: 'Outlook',
  microsoftTeams: 'Microsoft Teams',
};

/**
 * An export leaves out whatever was left at its default. The operation n8n runs
 * when none is named, by node and then resource ('' is the node's default one).
 */
const DEFAULT_OPERATIONS: Record<string, Record<string, string>> = {
  gmail: { '': 'send', message: 'send' },
  microsoftOutlook: { '': 'send', message: 'send' },
  microsoftTeams: { channelMessage: 'create', chatMessage: 'create' },
  sendGrid: { mail: 'send' },
  sendInBlue: { '': 'send', email: 'send' },
  googleSheets: { '': 'read', sheet: 'read' },
  slack: { user: 'info', search: 'search' },
  discord: { member: 'getAll' },
  telegram: { chat: 'get', file: 'get' },
};

/** A node that mostly sends also fetches. A list can come back empty; a get returns what was asked for. */
const FETCHES_MANY = /^(getAll|getMany|search|history|replies)$/;
const FETCHES_ONE =
  /^(get|info|member|administrators|getPresence|getProfile|getPermalink|lookupByEmail|mediaUrlGet|mediaDownload|download)$/;

function operationOf(st: string, params: any): string | undefined {
  const resource = String(params.resource ?? '');
  const op = typeof params.operation === 'string' ? params.operation : DEFAULT_OPERATIONS[st]?.[resource];
  // Teams calls posting a message 'create', the same word it uses for making a channel.
  return st === 'microsoftTeams' && resource.endsWith('Message') && op === 'create' ? 'post' : op;
}

/** Steps whose whole job is to let some items through and stop the rest. */
const STRUCTURAL_GATES: Record<string, string> = {
  filter: 'The filter can match nothing.',
  if: 'The condition can be false for every item.',
  switch: 'Every item can fall through without matching a branch.',
  removeDuplicates: 'Everything can be a duplicate of a previous run, leaving nothing new.',
  limit: 'The limit can resolve to zero items.',
  splitOut: 'The field being split can be an empty list.',
  splitInBatches: 'The list being looped over can be empty, so the loop body never runs.',
  compareDatasets: 'The comparison can find nothing on either side.',
};

/** Reads that legitimately return nothing. Type -> operations that can be empty. */
const EMPTY_READS: Record<string, string[]> = {
  googleSheets: ['read', 'getAll', 'lookup'],
  airtable: ['search', 'list', 'getAll'],
  notion: ['getAll', 'search'],
  gmail: ['getAll', 'get'],
  postgres: ['executeQuery', 'select'],
  mySql: ['executeQuery', 'select'],
  mongoDb: ['find'],
  hubspot: ['getAll', 'search'],
  googleCalendar: ['getAll'],
  googleDrive: ['list', 'search'],
  rssFeedRead: ['*'],
  supabase: ['getAll', 'get'],
};

function shortType(type: string): string {
  return type.split('.').pop() ?? type;
}

/** An IF sends every item down one of its two outputs. */
const IF_SPLIT: Split = {
  everyItemTakes: [0, 1],
  emptyOutput: {
    0: 'The condition can be false for every item.',
    1: 'The condition can be true for every item.',
  },
};

interface SwitchRouting {
  split: Split;
  /** The output only unmatched items reach, if there is one: n8n's "else". */
  fallbackOnly: number | null;
}

/**
 * How a Switch deals its items out, following n8n's own node: an item goes to
 * the output of a rule it matches, and one that matches none is dropped unless
 * a fallback output is set. null when the export doesn't say enough.
 */
function readSwitch(node: any): SwitchRouting | null {
  const params = node.parameters ?? {};
  const version = Number(node.typeVersion ?? 1);

  if (params.mode === 'expression') {
    // The expression names an output for every item; one it cannot name is an error, not a drop.
    const count = Number(params.numberOutputs ?? params.outputsAmount ?? 4);
    if (!Number.isInteger(count) || count < 1) return null;
    const outputs = Array.from({ length: count }, (_, i) => i);
    return {
      split: {
        everyItemTakes: outputs,
        emptyOutput: Object.fromEntries(outputs.map((o) => [o, 'Every item can be sent to another branch of the Switch.'])),
      },
      fallbackOnly: null,
    };
  }
  if (params.mode !== undefined && params.mode !== 'rules') return null;

  const rules = version >= 3 ? params.rules?.values : params.rules?.rules;
  if (!Array.isArray(rules) || rules.length === 0) return null;
  // Version 1 rules each name their output; later ones use the rule's own position.
  const ruleOutputs: number[] = rules.map((r: any, i: number) => (version < 2 ? Number(r?.output ?? 0) : i));
  if (!ruleOutputs.every(Number.isInteger)) return null;

  const setting = version >= 3 ? params.options?.fallbackOutput : params.fallbackOutput;
  let fallback: number | null = null;
  if (setting === 'extra' && version >= 3) fallback = rules.length;
  else if (/^\d+$/.test(String(setting))) fallback = Number(setting);

  const fallbackOnly = fallback !== null && !ruleOutputs.includes(fallback) ? fallback : null;
  const ruleCause =
    fallback === null
      ? 'Every item can go to another branch of the Switch, or match no rule and be dropped.'
      : 'Every item can go to another branch of the Switch.';
  const emptyOutput: Split['emptyOutput'] = Object.fromEntries(ruleOutputs.map((o) => [o, ruleCause]));
  if (fallbackOnly !== null) {
    emptyOutput[fallbackOnly] = 'Every item can match a rule, leaving nothing for the fallback branch.';
  }

  return {
    split: {
      everyItemTakes: fallback === null ? null : [...new Set([...ruleOutputs, fallback])],
      emptyOutput,
    },
    fallbackOnly,
  };
}

function classify(node: any): { role: NodeRole; writeKind?: WriteKind; writeTarget?: string; zeroEmit: ZeroEmit | null } {
  const type: string = node.type ?? '';
  const st = shortType(type);
  const lower = type.toLowerCase();
  const params = node.parameters ?? {};
  const op = operationOf(st, params);

  if (st === 'stickyNote') return { role: 'note', zeroEmit: null };
  // 'Respond to Webhook' answers a call; it starts nothing, whatever its name says.
  if (st !== 'respondToWebhook' && TRIGGER_HINTS.some((h) => lower.includes(h))) {
    return { role: 'trigger', zeroEmit: null };
  }
  if (st === 'stopAndError') return { role: 'error-handler', zeroEmit: null };

  if (STRUCTURAL_GATES[st]) {
    return { role: 'gate', zeroEmit: { cause: STRUCTURAL_GATES[st], certainty: 'structural' } };
  }

  const writeSpec = WRITE_OPS[st];
  if (writeSpec) {
    if (typeof writeSpec === 'string') {
      if (op && FETCHES_ONE.test(op)) return { role: 'read', zeroEmit: null };
      if (op && FETCHES_MANY.test(op)) {
        return { role: 'read', zeroEmit: { cause: `"${node.name}" can find no matching records.`, certainty: 'structural' } };
      }
      return { role: 'write', writeKind: writeSpec, writeTarget: WRITE_TARGETS[st] ?? st, zeroEmit: null };
    }
    if (op && writeSpec[op]) {
      return { role: 'write', writeKind: writeSpec[op], writeTarget: WRITE_TARGETS[st] ?? st, zeroEmit: null };
    }
  }

  // Raw SQL: read the verb rather than the operation name.
  if (st === 'postgres' || st === 'mySql') {
    const q = String(params.query ?? '').trim().toLowerCase();
    if (/^(insert|update|upsert|merge|delete)/.test(q)) {
      return { role: 'write', writeKind: 'create', writeTarget: WRITE_TARGETS[st], zeroEmit: null };
    }
    if (/^(select|with)/.test(q) || !q) {
      return { role: 'read', zeroEmit: { cause: 'The query can return no rows.', certainty: 'structural' } };
    }
  }

  if (st === 'httpRequest') {
    const method = String(params.method ?? 'GET').toUpperCase();
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      return { role: 'write', writeKind: 'send', writeTarget: 'an API', zeroEmit: null };
    }
    return {
      role: 'read',
      zeroEmit: { cause: 'The request can come back with an empty list.', certainty: 'possible' },
    };
  }

  const empties = EMPTY_READS[st];
  if (empties && (empties.includes('*') || (op && empties.includes(op)))) {
    return {
      role: 'read',
      zeroEmit: { cause: `"${node.name}" can find no matching records.`, certainty: 'structural' },
    };
  }

  if (st === 'code' || st === 'function' || st === 'functionItem') {
    return {
      role: 'transform',
      zeroEmit: { cause: 'The code step can return an empty list.', certainty: 'possible' },
    };
  }

  return { role: 'other', zeroEmit: null };
}

function readCadence(nodes: any[]): Cadence {
  for (const n of nodes) {
    const st = shortType(n.type ?? '');
    const p = n.parameters ?? {};
    if (st === 'scheduleTrigger') {
      const rule = p.rule?.interval?.[0];
      if (rule) {
        const field = rule.field ?? 'unknown';
        const every = rule.minutesInterval ?? rule.hoursInterval ?? rule.daysInterval ?? 1;
        const secs: Record<string, number> = { minutes: 60, hours: 3600, days: 86400, weeks: 604800 };
        const unit = String(field).replace(/s$/, '');
        const phrase = Number(every) === 1 ? `every ${unit}` : `every ${every} ${unit}s`;
        return {
          kind: 'schedule',
          description: phrase,
          intervalSeconds: (secs[field] ?? 0) * Number(every) || null,
          expectedIntervalKnown: true,
        };
      }
      return { kind: 'schedule', description: 'a schedule with no interval set', intervalSeconds: null, expectedIntervalKnown: false };
    }
    if (st === 'cron') {
      return { kind: 'schedule', description: 'a cron expression', intervalSeconds: null, expectedIntervalKnown: true };
    }
    if (st === 'intervalTrigger') {
      return { kind: 'schedule', description: 'a fixed interval', intervalSeconds: null, expectedIntervalKnown: true };
    }
  }
  for (const n of nodes) {
    const lower = String(n.type ?? '').toLowerCase();
    if (lower.includes('manualtrigger')) {
      return { kind: 'manual', description: 'the Execute Workflow button', intervalSeconds: null, expectedIntervalKnown: false };
    }
    if (lower.includes('webhook') || lower.includes('formtrigger') || lower.includes('chattrigger')) {
      return { kind: 'event', description: 'an incoming call from outside', intervalSeconds: null, expectedIntervalKnown: false };
    }
    if (lower.includes('trigger')) {
      return { kind: 'event', description: `the ${shortType(n.type)} event`, intervalSeconds: null, expectedIntervalKnown: false };
    }
  }
  return { kind: 'unknown', description: 'no trigger found', intervalSeconds: null, expectedIntervalKnown: false };
}

/**
 * How many regular outputs a step has, which the export doesn't say. A step has
 * one unless its node is listed here. null when it can't be worked out.
 */
function regularOutputs(node: any): number | null {
  const params = node.parameters ?? {};
  const version = Number(node.typeVersion ?? 1);

  switch (shortType(node.type ?? '')) {
    case 'if':
      return 2;
    case 'splitInBatches':
      return version >= 3 ? 2 : 1;
    case 'compareDatasets':
      return 4;
    case 'guardrails':
      return params.operation === 'sanitize' ? 1 : 2;
    case 'respondToWebhook':
      return params.enableResponseOutput || params.options?.enableResponseOutput ? 2 : 1;
    case 'sentimentAnalysis':
      return String(params.options?.categories ?? 'Positive, Neutral, Negative').split(',').length;
    case 'textClassifier': {
      const categories = params.categories?.categories;
      if (!Array.isArray(categories)) return null;
      return categories.length + (params.options?.fallback === 'other' ? 1 : 0);
    }
    case 'switch': {
      if (params.mode === 'expression') return Number(params.numberOutputs ?? params.outputsAmount ?? 4) || null;
      if (version < 3) return 4;
      const rules = params.rules?.values;
      if (!Array.isArray(rules)) return null;
      return rules.length + (params.options?.fallbackOutput === 'extra' ? 1 : 0);
    }
    default:
      return 1;
  }
}

/**
 * `onError: 'continueErrorOutput'` gives a node an error output after its
 * regular ones. `connected` is how many outputs the export wires up: anything
 * past the error output means the count is wrong (a community node with several
 * outputs), and every output is then read as a regular one.
 */
function errorOutputIndex(node: any, connected: number): number | null {
  if (node?.onError !== 'continueErrorOutput') return null;
  const count = regularOutputs(node);
  return count !== null && connected <= count + 1 ? count : null;
}

export function isN8nWorkflow(raw: any): boolean {
  return !!raw && typeof raw === 'object' && Array.isArray(raw.nodes) && typeof raw.connections === 'object';
}

export function parseN8n(raw: any): Workflow {
  const rawNodes: any[] = raw.nodes ?? [];
  const parseNotes: string[] = [];
  const switches = new Map<any, SwitchRouting>();
  // Hand-edited and generated exports can repeat an id, which would fold those
  // steps into one. Names are what n8n keeps unique, so fall back to them.
  const ids = rawNodes.map((n) => n.id).filter((id) => id !== undefined);
  const repeatsAnId = new Set(ids).size < ids.length;
  const idOf = (n: any): string => String((repeatsAnId ? n.name : n.id) ?? n.name ?? n.id);

  const nodes: WorkflowNode[] = rawNodes.map((n) => {
    const c = classify(n);
    const st = shortType(n.type ?? '');
    const routing = st === 'switch' ? readSwitch(n) : null;
    if (routing) switches.set(n, routing);
    const split = st === 'if' ? IF_SPLIT : routing?.split;
    // With nowhere for an item to be dropped, "can fall through" would be wrong.
    const zeroEmit: ZeroEmit | null =
      routing && routing.split.everyItemTakes && c.zeroEmit
        ? { ...c.zeroEmit, cause: 'Every item can be sent to another branch of the Switch.' }
        : c.zeroEmit;
    const credentials: CredentialRef[] = Object.entries(n.credentials ?? {}).map(
      ([rawType, val]: [string, any]) => ({
        rawType,
        providerId: resolveProvider(rawType, 'n8n')?.id ?? null,
        authKind: guessAuthKind(rawType),
        label: typeof val?.name === 'string' ? val.name : undefined,
      }),
    );
    return {
      id: idOf(n),
      label: String(n.name ?? n.id ?? 'unnamed step'),
      platformType: String(n.type ?? ''),
      role: c.role,
      writeKind: c.writeKind,
      writeTarget: c.writeTarget,
      zeroEmit,
      split,
      inert: st === 'noOp',
      onFailureOnly: st === 'errorTrigger',
      credentials,
      errorHandling: {
        hasErrorBranch: n.onError === 'continueErrorOutput',
        retries: n.retryOnFail === true,
        continueOnFail: n.continueOnFail === true || n.onError === 'continueRegularOutput',
        alwaysOutputData: n.alwaysOutputData === true,
      },
      disabled: n.disabled === true,
    };
  });

  // n8n keys connections by node NAME; the model keys by id. Bridge it.
  const idByName = new Map(rawNodes.map((n) => [String(n.name), idOf(n)]));
  const edges: WorkflowEdge[] = [];
  let oddlyWritten = false;
  for (const [sourceName, outputs] of Object.entries<any>(raw.connections ?? {})) {
    const from = idByName.get(sourceName);
    if (!from) continue;
    const sourceNode = rawNodes.find((n) => String(n.name) === sourceName);
    const isIf = shortType(sourceNode?.type ?? '') === 'if';
    const fallbackOnly = switches.get(sourceNode)?.fallbackOnly ?? null;
    // n8n writes `{ main: [[conn, …], …] }`. Hand-made and generated exports drop a level of it.
    oddlyWritten ||= Array.isArray(outputs);
    const channels = Array.isArray(outputs) ? { main: outputs } : (outputs ?? {});
    for (const [channel, value] of Object.entries<any>(channels)) {
      const list: any[] = Array.isArray(value) ? value : [];
      const flat = list.some((entry) => entry && !Array.isArray(entry));
      oddlyWritten ||= flat;
      const groups: any[][] = (flat ? [list] : list).map((group) => group ?? []);
      const connected = groups.reduce((count, group, i) => (group.length ? i + 1 : count), 0);
      const errorIndex = channel === 'main' ? errorOutputIndex(sourceNode, connected) : null;
      groups.forEach((group, outputIndex) => {
        group.forEach((conn: any) => {
          const to = idByName.get(String(conn?.node));
          if (!to) return;
          let edgeChannel = channel;
          if (outputIndex === errorIndex) edgeChannel = 'error';
          else if (channel === 'main' && isIf) edgeChannel = outputIndex === 0 ? 'true' : 'false';
          else if (channel === 'main' && outputIndex === fallbackOnly) edgeChannel = 'else';
          // `ai_*` connections hand a step its model, memory or tools.
          const attachment = channel.startsWith('ai_');
          edges.push({ from, to, channel: edgeChannel, output: outputIndex, attachment, gate: null });
        });
      });
    }
  }
  if (oddlyWritten) {
    parseNotes.push(
      'Some connections in this export are not written the way n8n writes them. They were read as far as they could be, so check the findings against the canvas.',
    );
  }

  const triggerIds = nodes.filter((n) => n.role === 'trigger').map((n) => n.id);
  const hasErrorTrigger = rawNodes.some((n) => shortType(n.type ?? '') === 'errorTrigger');
  const settings = raw.settings ?? {};

  if (!raw.id && !raw.versionId) {
    parseNotes.push('This looks like a template export rather than a live workflow export.');
  }

  return {
    platform: 'n8n',
    name: String(raw.name ?? 'Untitled workflow'),
    nodes,
    edges,
    triggerIds,
    cadence: readCadence(rawNodes),
    errorPolicy: {
      workflowLevelHandler: Boolean(settings.errorWorkflow) || hasErrorTrigger,
      storesFailedRuns: null,
      maxErrors: null,
      notes: [],
    },
    parseNotes,
  };
}
