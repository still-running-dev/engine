/**
 * CHECK 4 — write steps that can complete having written zero rows.
 *
 * The question this answers is NOT "did this workflow write nothing" — static
 * JSON can never answer that. It answers "can this workflow finish green having
 * written nothing, and would anyone notice". That is a blind-spot report, not a
 * bug report, and the wording throughout keeps that distinction.
 *
 * Method: for every write node W, find the nodes that DOMINATE it — the steps
 * that every path from a trigger to W must pass through. If any dominator can
 * emit zero items, W is skipped entirely and the run still reports success.
 * The exception is a step that deals items between branches which all end in a
 * write: it can skip any one of them, but not leave the run with nothing.
 *
 * Dominators rather than path enumeration, because a 246-node workflow with 40
 * branches has too many paths to walk, and because a gate only truly starves W
 * if there is no alternative path around it. Dominance is exactly that property.
 */

import { bySource, computeDominators, reachable, runEdges, surelyReaching } from '../graph.js';
import type { Finding, Workflow, WorkflowEdge, WorkflowNode, ZeroEmit } from '../model.js';
import { SEVERITY_ORDER } from '../model.js';

/**
 * A message sent on a false/else/error branch is an alert, not a data write.
 * Distinguishing these is what stops the check flagging every Slack node in
 * every workflow — and it tells us whether the empty case reaches a human.
 */
const ALERT_CHANNELS = new Set(['false', 'else', 'error']);
const ALERT_TARGETS =
  /slack|telegram|discord|gmail|email|twilio|whatsapp|pushover|outlook|microsoft-?teams|google-?chat|mattermost|rocketchat|matrix|signl4|sendgrid|sendinblue|brevo|mailgun|mailjet|awsses|awssns|messagebird|vonage|plivo|mocean|msg91|viber|facebook-messenger|green-api|resend/i;

/**
 * The message need not sit directly on the branch: false -> No-Op -> Slack is
 * the same alert. Further along it counts only if everything leading into it
 * comes off the branch, through steps that do nothing or through other
 * messages. Behind anything else, even a step that only prepares data, the
 * message may well be the branch's real work.
 */
export function findAlertNodes(wf: Workflow): Set<string> {
  const into = new Map<string, WorkflowEdge[]>();
  for (const e of wf.edges) {
    if (!e.attachment) into.set(e.to, [...(into.get(e.to) ?? []), e]);
  }

  const alerts = new Set<string>();
  /** Steps that carry nothing but the branch onward. */
  const carriers = new Set<string>();
  const failureStarts = new Set(wf.nodes.filter((n) => n.onFailureOnly).map((n) => n.id));
  const direct = (e: WorkflowEdge) => ALERT_CHANNELS.has(e.channel) || failureStarts.has(e.from);
  const offBranch = (e: WorkflowEdge) => direct(e) || carriers.has(e.from);

  // Grown outwards until nothing changes, so a loop never vouches for itself.
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of wf.nodes) {
      const edges = into.get(n.id) ?? [];
      if (carriers.has(n.id) || !edges.some(offBranch)) continue;
      const only = edges.every(offBranch);
      const message =
        n.writeKind === 'send' && ALERT_TARGETS.test(n.platformType + ' ' + (n.writeTarget ?? ''));
      if (message && (only || edges.some(direct))) alerts.add(n.id);
      if (only && (message || n.inert || n.disabled)) {
        carriers.add(n.id);
        changed = true;
      }
    }
  }

  for (const n of wf.nodes) {
    if (n.role === 'error-handler') alerts.add(n.id);
  }
  return alerts;
}

/** Something that can leave a write with nothing: a step, or a filter on a link. */
export interface Starver {
  /** As printed in the chain. */
  name: string;
  cause: string;
  certainty: ZeroEmit['certainty'];
  /** The alert another branch is sure to reach when it does. null: nobody is told. */
  alert: WorkflowNode | null;
  /** What to say when nobody is. */
  unheard: string;
  alwaysOutputData: boolean;
  /** How far along the write's route it sits, so a chain prints in run order. */
  position: number;
}

const NOTHING_ELSE = 'Nothing else leaves that step, so the empty case reaches nobody.';
const SILENT_BRANCHES =
  'Other branches leave that step, but none of them is sure to end in an alert or an error, so nobody is told.';
const SILENT_FILTER = 'Nothing catches what that filter stops, so the empty case reaches nobody.';

/** Each data write in the workflow, with everything that could leave it with nothing. */
export function traceWrites(wf: Workflow) {
  const byId = new Map(wf.nodes.map((n) => [n.id, n]));
  const edges = runEdges(wf);
  const forward = edges.filter((e) => e.channel !== 'error');
  const next = bySource(forward);
  const dom = computeDominators(wf, edges);
  // A disabled alert tells nobody.
  const alertIds = new Set([...findAlertNodes(wf)].filter((id) => !byId.get(id)!.disabled));

  // Alerts are not data writes. A skipped alert is a real problem but a
  // different one, and lumping them together is what makes these tools noisy.
  const isDataWrite = (n: WorkflowNode) => n.role === 'write' && !alertIds.has(n.id);
  const raisesAlarm = (n: WorkflowNode) => alertIds.has(n.id) || n.role === 'error-handler';
  const surelyWrites = surelyReaching(wf, edges, isDataWrite);
  const surelyAlarms = surelyReaching(wf, edges, raisesAlarm);

  /** A step that deals items out, where whichever way they go something gets written. */
  const alwaysWrites = (n: WorkflowNode) => !!n.split && surelyWrites.has(n.id);

  /**
   * The empty case is caught only if a branch the items can take instead of
   * `taken` is sure to tell somebody. A second branch that merely exists, or an
   * error output an empty result never goes down, tells nobody.
   */
  function otherBranches(stepId: string, taken: Set<number>) {
    const others = (next.get(stepId) ?? []).filter((e) => !taken.has(e.output));
    const heard = others.find((e) => !e.gate && surelyAlarms.has(e.to));
    if (!heard) return { count: others.length, alert: null };
    const certain = bySource(forward.filter((e) => surelyAlarms.has(e.to)));
    const alert = [...reachable(certain, [heard.to])].map((id) => byId.get(id)!).find(raisesAlarm);
    return { count: others.length, alert: alert ?? null };
  }

  function starversOf(w: WorkflowNode): Starver[] {
    const dominators = dom.get(w.id) ?? new Set<string>();
    const starvers: Starver[] = [];

    for (const id of dominators) {
      const d = byId.get(id);
      if (id === w.id || !d?.zeroEmit || alwaysWrites(d)) continue;

      // The step's outputs that get to the write without coming back through it.
      const taken = new Set(
        (next.get(id) ?? []).filter((e) => reachable(next, [e.to], id).has(w.id)).map((e) => e.output),
      );
      let cause = d.zeroEmit.cause;
      if (d.split) {
        const causes = [...taken].map((o) => d.split!.emptyOutput[o]);
        if (causes.includes(null)) continue;
        cause =
          taken.size > 1
            ? 'Every item can take a branch where a later step stops it.'
            : (causes[0] ?? cause);
      }

      const { count, alert } = otherBranches(id, taken);
      starvers.push({
        name: `"${d.label}"`,
        cause,
        certainty: d.zeroEmit.certainty,
        alert,
        unheard: count > 0 ? SILENT_BRANCHES : NOTHING_ELSE,
        alwaysOutputData: d.errorHandling.alwaysOutputData,
        position: dom.get(id)!.size,
      });
    }

    // A filter sitting on a link (Make puts them there rather than in a step).
    for (const e of forward) {
      if (!e.gate || !dominators.has(e.from) || !dominators.has(e.to)) continue;
      const from = byId.get(e.from)!;
      if (alwaysWrites(from)) continue;
      const alert = from.split ? otherBranches(e.from, new Set([e.output])).alert : null;
      starvers.push({
        name: e.gate.label ? `the filter "${e.gate.label}"` : `an unnamed filter before "${byId.get(e.to)!.label}"`,
        cause: e.gate.cause,
        certainty: 'structural',
        alert,
        unheard: SILENT_FILTER,
        alwaysOutputData: false,
        position: dom.get(e.to)!.size - 0.5,
      });
    }

    return starvers;
  }

  return {
    alertIds,
    writes: wf.nodes
      .filter((n) => !n.disabled && isDataWrite(n))
      .map((node) => ({ node, starvers: starversOf(node) })),
  };
}

/**
 * Whether a run in which nothing fails can get to any of the alerts. An empty
 * run raises no error, so an alert behind an error output or an error workflow
 * never hears about it.
 */
function alertsWithoutFailure(wf: Workflow, alertIds: Set<string>): boolean {
  const edges = runEdges(wf);
  const fedBySomething = new Set(edges.map((e) => e.to));
  const starts = wf.nodes
    .filter((n) => !n.onFailureOnly && (wf.triggerIds.includes(n.id) || !fedBySomething.has(n.id)))
    .map((n) => n.id);
  const run = reachable(bySource(edges.filter((e) => e.channel !== 'error')), starts);
  return [...alertIds].some((id) => run.has(id));
}

/** What the report says about whether anyone would find out. */
function whoWouldNotice(wf: Workflow, alerted: boolean, errorHandled: boolean): string {
  if (alerted) {
    return 'This workflow sends an alert from at least one branch, so it is not silent everywhere. Check whether that alert covers this case. ';
  }
  if (wf.cadence.expectedIntervalKnown) {
    return 'This workflow runs on a stated schedule, so you can tell when it stops running. An empty run still finishes on time, and nothing here tells anyone about it. ';
  }
  return (
    'Nothing in this workflow would surface an empty run: no alert it can reach, and no expected rhythm. ' +
    (errorHandled ? 'Its error handling does not help here, because an empty run raises no error. ' : '')
  );
}

export function checkZeroWrite(wf: Workflow): Finding[] {
  const findings: Finding[] = [];
  const { alertIds, writes } = traceWrites(wf);
  if (writes.length === 0) return findings;

  /**
   * Could anything notice an empty run? Either an alert the run can get to, or a
   * known rhythm to measure against. If neither, silence is total — and that is
   * the only case worth shouting about.
   */
  const alerted = alertsWithoutFailure(wf, alertIds);
  const hasSafetyNet = alerted || wf.cadence.expectedIntervalKnown;
  const errorHandled =
    wf.errorPolicy.workflowLevelHandler || wf.nodes.some((n) => !n.disabled && n.errorHandling.hasErrorBranch);

  const soleWrite = writes.length === 1;

  for (const { node: w, starvers } of writes) {
    if (starvers.length === 0) {
      // Nothing upstream can starve it. Still worth one quiet note if the write
      // is set to swallow its own failures.
      if (w.errorHandling.continueOnFail) {
        findings.push({
          checkId: 'zero-write',
          severity: 'medium',
          nodeId: w.id,
          nodeLabel: w.label,
          title: `"${w.label}" is set to carry on when it fails`,
          ifItGoesQuiet: `The write fails, the run continues to the end, and the execution is recorded as a success. Nothing writes and nothing is flagged.`,
          detail:
            'Continue-on-fail is the right setting when a later step handles the failure. Nothing downstream of this node looks like it does.',
        });
      }
      continue;
    }

    const unguarded = starvers.filter((s) => !s.alert);
    const structural = unguarded.filter((s) => s.certainty === 'structural');
    const worst = structural[0] ?? unguarded[0] ?? starvers[0]!;

    let severity: Finding['severity'];
    if (structural.length > 0 && !hasSafetyNet) {
      // Nothing here could tell you it happened.
      severity = soleWrite ? 'critical' : 'high';
    } else if (structural.length > 0) {
      // Real, but an alert or a known rhythm gives somebody a way to find out.
      severity = soleWrite ? 'medium' : 'low';
    } else if (unguarded.length > 0) {
      severity = hasSafetyNet ? 'low' : 'medium';
    } else {
      severity = 'low';
    }

    // Pick the most telling steps (structural first), then print them in the
    // order a run reaches them, which the picking order isn't: B's
    // Code -> Filter -> write used to read "Filter" -> "Code" -> write.
    const chainNames = [...new Set([...structural, ...unguarded, ...starvers])]
      .slice(0, 3)
      .sort((a, b) => a.position - b.position)
      .map((s) => s.name)
      .join(' -> ');

    const target = w.writeTarget ? ` to ${w.writeTarget}` : '';

    findings.push({
      checkId: 'zero-write',
      severity,
      nodeId: w.id,
      nodeLabel: w.label,
      title: `"${w.label}" can be skipped entirely and the run still finishes green`,
      ifItGoesQuiet:
        `${worst.cause} Every path to "${w.label}" goes through it, so nothing is written${target}, ` +
        `every step shows as successful, and the execution list looks exactly like a normal day.` +
        (soleWrite ? ' This is the only write in the workflow, so the run does nothing at all.' : ''),
      detail:
        `Chain: ${chainNames} -> "${w.label}". ` +
        (worst.alert
          ? `Another branch off that step reaches "${worst.alert.label}", so the empty case does reach something.`
          : worst.unheard) +
        (worst.alwaysOutputData
          ? ' Note: that step has "always output data" switched on, so it pushes an empty item through rather than stopping — the write may run and write a blank row instead of nothing at all.'
          : ''),
      howToCheck:
        // A write whose every starver has a branch that tells somebody is covered, whatever the rest says.
        whoWouldNotice(wf, alerted || unguarded.length === 0, errorHandled) +
        'Static analysis can only tell you this is possible. Whether it is happening needs run history: compare items written per run against the same run a week ago.',
    });
  }

  // A 246-node workflow can generate forty of these. Three is a report; forty
  // is wallpaper that gets closed.
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  if (findings.length > 3) {
    const rest = findings.length - 3;
    const top = findings.slice(0, 3);
    top.push({
      checkId: 'zero-write',
      severity: 'info',
      nodeId: null,
      nodeLabel: null,
      title: `${rest} more write step${rest === 1 ? '' : 's'} with the same pattern`,
      ifItGoesQuiet: 'Same story as above, further down the workflow.',
      detail: 'Showing the three that matter most. The rest follow the same shape.',
    });
    return top;
  }

  return findings;
}
