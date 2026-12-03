/**
 * Walking the run graph. Everything here reads the platform-neutral model only.
 */

import type { Workflow, WorkflowEdge, WorkflowNode } from './model.js';

/** Edges grouped by the step they leave. */
export function bySource(edges: WorkflowEdge[]): Map<string, WorkflowEdge[]> {
  const out = new Map<string, WorkflowEdge[]>();
  for (const e of edges) {
    const list = out.get(e.from);
    if (list) list.push(e);
    else out.set(e.from, [e]);
  }
  return out;
}

/**
 * The routes a run can take between enabled steps. Attachments are not routes.
 * A disabled step passes its input straight on, so the route into it carries on
 * to whatever follows.
 */
export function runEdges(wf: Workflow): WorkflowEdge[] {
  const byId = new Map(wf.nodes.map((n) => [n.id, n]));
  const flow = wf.edges.filter((e) => !e.attachment);
  const next = bySource(flow);
  const out: WorkflowEdge[] = [];

  const follow = (edge: WorkflowEdge, to: string, gate: WorkflowEdge['gate'], seen: Set<string>) => {
    const target = byId.get(to);
    if (!target) return;
    if (!target.disabled) {
      out.push({ ...edge, to, gate });
      return;
    }
    if (seen.has(to)) return;
    seen.add(to);
    for (const e of next.get(to) ?? []) {
      if (e.channel !== 'error') follow(edge, e.to, gate ?? e.gate, seen);
    }
  };

  for (const e of flow) {
    if (byId.get(e.from)?.disabled === false) follow(e, e.to, e.gate, new Set());
  }
  return out;
}

/** Iterative dominator computation from a virtual entry over all triggers. */
export function computeDominators(wf: Workflow, edges = runEdges(wf)): Map<string, Set<string>> {
  const ENTRY = '\u0000entry';
  const ids = wf.nodes.filter((n) => !n.disabled).map((n) => n.id);
  const idSet = new Set(ids);

  const preds = new Map<string, string[]>();
  for (const id of ids) preds.set(id, []);
  preds.set(ENTRY, []);

  for (const e of edges) {
    // Error branches are not the normal path; a node reached only via an error
    // branch should not be treated as part of the happy path.
    if (e.channel === 'error') continue;
    if (!idSet.has(e.from) || !idSet.has(e.to)) continue;
    preds.get(e.to)!.push(e.from);
  }
  for (const t of wf.triggerIds) {
    if (idSet.has(t)) preds.get(t)!.push(ENTRY);
  }
  // Nodes with no predecessor at all hang off the entry, otherwise they are
  // unreachable and dominance is undefined for them.
  for (const id of ids) {
    if (preds.get(id)!.length === 0) preds.get(id)!.push(ENTRY);
  }

  const all = new Set([ENTRY, ...ids]);
  const dom = new Map<string, Set<string>>();
  dom.set(ENTRY, new Set([ENTRY]));
  for (const id of ids) dom.set(id, new Set(all));

  let changed = true;
  let guard = 0;
  while (changed && guard++ < 200) {
    changed = false;
    for (const id of ids) {
      const ps = preds.get(id)!;
      let next: Set<string> | null = null;
      for (const p of ps) {
        const dp = dom.get(p);
        if (!dp) continue;
        if (next === null) {
          next = new Set(dp);
        } else {
          for (const x of [...next]) if (!dp.has(x)) next.delete(x);
        }
      }
      if (next === null) next = new Set<string>();
      next.add(id);
      const cur = dom.get(id)!;
      if (next.size !== cur.size || [...next].some((x) => !cur.has(x))) {
        dom.set(id, next);
        changed = true;
      }
    }
  }
  return dom;
}

/** Every step reachable from `starts`, nearest first, the starts included. `avoid` is never entered. */
export function reachable(
  next: Map<string, WorkflowEdge[]>,
  starts: string[],
  avoid?: string,
): Set<string> {
  const seen = new Set(starts.filter((id) => id !== avoid));
  // A Set iterates over what is added while it is being walked.
  for (const id of seen) {
    for (const e of next.get(id) ?? []) {
      if (e.to !== avoid) seen.add(e.to);
    }
  }
  return seen;
}

/**
 * The steps from which a run holding at least one item is certain to get to a
 * target, whatever the data. A filter or a search on the way, a branch that
 * leads nowhere, or an item that can be dropped all break the certainty. A step
 * we cannot read (a Code step) gets the benefit of the doubt.
 *
 * A branch that is certain to lead back to the step that chose it (a polling
 * loop) loses nothing either: its items face the same choice again.
 */
export function surelyReaching(
  wf: Workflow,
  edges: WorkflowEdge[],
  isTarget: (n: WorkflowNode) => boolean,
): Set<string> {
  const next = bySource(edges.filter((e) => e.channel !== 'error'));
  const live = wf.nodes.filter((n) => !n.disabled);

  /** Grown backwards from the targets until nothing changes, so a loop never vouches for itself. */
  const grow = (
    target: (n: WorkflowNode) => boolean,
    loopingBack?: (stepId: string) => Set<string>,
  ): Set<string> => {
    const found = new Set(live.filter(target).map((n) => n.id));

    const certain = (n: WorkflowNode): boolean => {
      const out = next.get(n.id) ?? [];
      if (!n.split) {
        if (n.zeroEmit?.certainty === 'structural') return false;
        return out.some((e) => !e.gate && found.has(e.to));
      }
      const outputs = n.split.everyItemTakes;
      const leads = (output: number, to: Set<string>) => out.some((e) => e.output === output && to.has(e.to));
      if (!outputs?.some((o) => leads(o, found))) return false;
      const back = loopingBack?.(n.id);
      return outputs.every((o) => leads(o, found) || (!!back && leads(o, back)));
    };

    let changed = true;
    while (changed) {
      changed = false;
      for (const n of live) {
        if (!found.has(n.id) && certain(n)) {
          found.add(n.id);
          changed = true;
        }
      }
    }
    return found;
  };

  const loops = new Map<string, Set<string>>();
  return grow(isTarget, (stepId) => {
    let back = loops.get(stepId);
    if (!back) loops.set(stepId, (back = grow((n) => n.id === stepId)));
    return back;
  });
}
