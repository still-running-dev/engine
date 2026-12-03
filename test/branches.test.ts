import { describe, it, expect } from 'vitest';
import { analyze, classifyNodes } from '../src/index.js';
import { wf, node, write, iff, fan, merge, type Json } from './helpers.js';

type Result = ReturnType<typeof analyze>;

const hook = () => node('Webhook', 'n8n-nodes-base.webhook');
const sheets = (name = 'Sheets') =>
  node(name, 'n8n-nodes-base.googleSheets', { parameters: { operation: 'append' } });
const slack = (name = 'Slack') => node(name, 'n8n-nodes-base.slack');
const noOp = (name = 'No-Op') => node(name, 'n8n-nodes-base.noOp');
const filter = (name = 'Filter') => node(name, 'n8n-nodes-base.filter');
const sw = (parameters: Json, typeVersion = 3.2) =>
  node('Switch', 'n8n-nodes-base.switch', { parameters, typeVersion });
const rules = (count: number, options: Json = {}) => ({
  rules: { values: Array.from({ length: count }, () => ({})) },
  options,
});

const zeroWrite = (r: Result) => r.findings.filter((f) => f.checkId === 'zero-write' && f.nodeId);
const flagged = (r: Result) => zeroWrite(r).map((f) => f.nodeLabel).sort();
const about = (r: Result, label: string) => zeroWrite(r).find((f) => f.nodeLabel === label)!;
const guarded = (r: Result) => r.protections.filter((p) => p.kind === 'guarded-write').map((p) => p.nodeLabel);
const roles = (raw: Json) => Object.fromEntries(classifyNodes(raw).map((n) => [n.label, n.role]));

/** Webhook -> IF, Sheets on true, whatever is given on false. */
const ifWith = (nodes: Json[], onFalse: string | null, ...rest: Json[]) =>
  wf('t', [hook(), iff('IF'), sheets(), ...nodes],
    merge(fan('Webhook', 'IF'), fan('IF', 'Sheets', onFalse), ...rest));

describe('a second branch covers the empty case only if it tells somebody', () => {
  it('does not count a branch to a No-Op', () => {
    const r = analyze(ifWith([noOp()], 'No-Op'));

    expect(about(r, 'Sheets').severity).toBe('critical');
    expect(about(r, 'Sheets').detail).toContain('none of them is sure to end in an alert or an error');
    expect(about(r, 'Sheets').howToCheck).toContain('Nothing in this workflow would surface an empty run');
    expect(guarded(r)).toEqual([]);
  });

  it('follows the branch to an alert further along', () => {
    const raw = ifWith([noOp(), slack()], 'No-Op', fan('No-Op', 'Slack'));
    const r = analyze(raw);

    expect(roles(raw)['Slack']).toBe('alert');
    expect(flagged(r)).toEqual(['Sheets']);
    expect(about(r, 'Sheets').severity).toBe('low');
    expect(about(r, 'Sheets').detail).toContain('reaches "Slack"');
    expect(guarded(r)).toEqual(['Sheets']);
  });

  const fail = () => node('Fail', 'n8n-nodes-base.stopAndError');

  it('counts a Stop and Error step', () => {
    expect(guarded(analyze(ifWith([fail()], 'Fail')))).toEqual(['Sheets']);
  });

  it('gives a Code step on the way there the benefit of the doubt', () => {
    const r = analyze(ifWith([node('Format', 'n8n-nodes-base.code'), fail()], 'Format', fan('Format', 'Fail')));

    expect(guarded(r)).toEqual(['Sheets']);
  });

  it('does not count a Stop and Error that a filter on the way can drop', () => {
    const r = analyze(ifWith([filter(), fail()], 'Filter', fan('Filter', 'Fail')));

    expect(guarded(r)).toEqual([]);
  });

  it('does not count a disabled alert', () => {
    const r = analyze(ifWith([{ ...slack(), disabled: true }], 'Slack'));

    expect(guarded(r)).toEqual([]);
    expect(about(r, 'Sheets').severity).toBe('critical');
    expect(r.protections.map((p) => p.kind)).not.toContain('alert-branch');
    expect(roles(ifWith([{ ...slack(), disabled: true }], 'Slack'))['Slack']).toBe('alert');
  });

  it('does not count an error output, which an empty result never takes', () => {
    const find = node('Find', 'n8n-nodes-base.airtable', {
      parameters: { operation: 'search' },
      onError: 'continueErrorOutput',
    });
    const r = analyze(
      wf('t', [hook(), find, sheets(), slack()], merge(fan('Webhook', 'Find'), fan('Find', 'Sheets', 'Slack'))),
    );

    expect(guarded(r)).toEqual([]);
    expect(about(r, 'Sheets').detail).toContain('Nothing else leaves that step');
  });
});

describe('what counts as an alert', () => {
  it('keeps a message the normal route also reaches as a write', () => {
    const raw = ifWith([noOp(), slack('Report')], 'No-Op', fan('No-Op', 'Report'), fan('Sheets', 'Report'));

    expect(roles(raw)['Report']).toBe('write');
  });

  it('keeps a message that follows a data write on the false branch as a write', () => {
    const raw = ifWith([write('Archive'), slack()], 'Archive', fan('Archive', 'Slack'));

    expect(roles(raw)['Slack']).toBe('write');
  });

  it('does not turn the output of work on the false branch into an alert', () => {
    // "No conflict found" is the false branch, and the request it prepares is the point of the run.
    const raw = ifWith([node('Prepare', 'n8n-nodes-base.code'), slack('Ask')], 'Prepare', fan('Prepare', 'Ask'));

    expect(roles(raw)['Ask']).toBe('write');
  });

  it('leaves the branches of a second condition to that condition', () => {
    const raw = ifWith([iff('Changed?'), slack('Tell the team'), noOp()], 'Changed?', fan('Changed?', 'Tell the team', 'No-Op'));

    expect(roles(raw)['Tell the team']).toBe('write');
  });

  it('carries on past the first alert', () => {
    const raw = ifWith([slack('Page'), slack('Log it')], 'Page', fan('Page', 'Log it'));

    expect(roles(raw)['Log it']).toBe('alert');
  });
});

describe('an IF whose branches all write', () => {
  const both = ifWith([write('Airtable')], 'Airtable');

  it('reports neither write, and claims no alert coverage for them', () => {
    const r = analyze(both);

    expect(flagged(r)).toEqual([]);
    expect(guarded(r)).toEqual([]);
  });

  it('still reports a filter in front of the IF, which can stop both', () => {
    const r = analyze(
      wf('t', [hook(), filter(), iff('IF'), sheets(), write('Airtable')],
        merge(fan('Webhook', 'Filter'), fan('Filter', 'IF'), fan('IF', 'Sheets', 'Airtable'))),
    );

    expect(flagged(r)).toEqual(['Airtable', 'Sheets']);
    expect(about(r, 'Airtable').detail).toContain('Chain: "Filter" -> "Airtable".');
  });

  it('counts writes further down each branch', () => {
    const r = analyze(ifWith([noOp(), write('Airtable')], 'No-Op', fan('No-Op', 'Airtable')));

    expect(flagged(r)).toEqual([]);
  });

  it('does not count a write its own branch can filter away', () => {
    const r = analyze(ifWith([filter(), write('Airtable')], 'Filter', fan('Filter', 'Airtable')));

    expect(flagged(r)).toEqual(['Airtable', 'Sheets']);
  });

  it('does not flag a write both outputs lead to', () => {
    const r = analyze(wf('t', [hook(), iff('IF'), sheets()], merge(fan('Webhook', 'IF'), fan('IF', 'Sheets', 'Sheets'))));

    expect(flagged(r)).toEqual([]);
  });

  it('does not blame a polling loop: its items come back to the same question', () => {
    const wait = node('Wait', 'n8n-nodes-base.wait');
    const r = analyze(ifWith([wait], 'Wait', fan('Wait', 'IF')));

    expect(flagged(r)).toEqual([]);
  });

  it('still flags a loop that can drop an item on the way round', () => {
    const r = analyze(ifWith([filter()], 'Filter', fan('Filter', 'IF')));

    expect(flagged(r)).toEqual(['Sheets']);
  });

  it('does not let a loop vouch for itself', () => {
    // Neither output writes; they only go round.
    const r = analyze(
      wf('t', [hook(), iff('Outer'), sheets(), iff('IF'), noOp('A'), noOp('B')],
        merge(fan('Webhook', 'Outer'), fan('Outer', 'Sheets', 'IF'), fan('IF', 'A', 'B'), fan('A', 'IF'), fan('B', 'IF'))),
    );

    expect(flagged(r)).toEqual(['Sheets']);
  });

  it('says which way the condition has to go for each branch', () => {
    // Only the false branch writes.
    const r = analyze(wf('t', [hook(), iff('IF'), sheets()], merge(fan('Webhook', 'IF'), fan('IF', null, 'Sheets'))));

    expect(about(r, 'Sheets').ifItGoesQuiet).toContain('The condition can be true for every item.');
  });
});

describe('Switch', () => {
  const two = (parameters: Json, extra: Json[] = [], ...outputs: Array<string | null>) =>
    wf('t', [hook(), sw(parameters), sheets(), write('Airtable'), ...extra],
      merge(fan('Webhook', 'Switch'), fan('Switch', 'Sheets', 'Airtable', ...outputs)));

  it('flags writes on a Switch that can drop an item', () => {
    const r = analyze(two(rules(2)));

    expect(flagged(r)).toEqual(['Airtable', 'Sheets']);
    expect(about(r, 'Sheets').ifItGoesQuiet).toContain('or match no rule and be dropped');
    expect(about(r, 'Sheets').detail).toContain('Other branches leave that step');
  });

  it('is quiet when the rules and an extra fallback all write', () => {
    const r = analyze(two(rules(2, { fallbackOutput: 'extra' }), [write('Rest')], 'Rest'));

    expect(flagged(r)).toEqual([]);
  });

  it('flags the writes when the extra fallback output leads nowhere', () => {
    const r = analyze(two(rules(2, { fallbackOutput: 'extra' })));

    expect(flagged(r)).toEqual(['Airtable', 'Sheets']);
    expect(about(r, 'Sheets').ifItGoesQuiet).not.toContain('dropped');
  });

  it('reads a message on the extra fallback output as an alert', () => {
    const raw = two(rules(2, { fallbackOutput: 'extra' }), [slack()], 'Slack');
    const r = analyze(raw);

    expect(roles(raw)['Slack']).toBe('alert');
    expect(guarded(r).sort()).toEqual(['Airtable', 'Sheets']);
  });

  it('is quiet when the fallback shares a rule output and every output writes', () => {
    expect(flagged(analyze(two(rules(2, { fallbackOutput: 0 }))))).toEqual([]);
  });

  it('is quiet in expression mode when every output writes', () => {
    expect(flagged(analyze(two({ mode: 'expression', numberOutputs: 2 })))).toEqual([]);
  });

  it('reads a version 1 fallback output no rule uses as the else branch', () => {
    const raw = wf('t', [hook(), sw({ rules: { rules: [{ output: 1 }] }, fallbackOutput: 0 }, 1), slack(), sheets()],
      merge(fan('Webhook', 'Switch'), fan('Switch', 'Slack', 'Sheets')));

    expect(roles(raw)['Slack']).toBe('alert');
    expect(guarded(analyze(raw))).toEqual(['Sheets']);
  });
});

describe('steps that must not hide a filter', () => {
  it('looks past an AI model attached to a step', () => {
    const r = analyze(
      wf('t', [hook(), filter(), node('Agent', '@n8n/n8n-nodes-langchain.agent'), sheets(),
        node('Model', '@n8n/n8n-nodes-langchain.lmChatOpenAi')],
        {
          ...merge(fan('Webhook', 'Filter'), fan('Filter', 'Agent'), fan('Agent', 'Sheets')),
          Model: { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel', index: 0 }]] },
        }),
    );

    expect(about(r, 'Sheets').severity).toBe('critical');
  });

  it('looks past a disabled step', () => {
    const r = analyze(
      wf('t', [hook(), filter(), { ...noOp('Off'), disabled: true }, sheets()],
        merge(fan('Webhook', 'Filter'), fan('Filter', 'Off'), fan('Off', 'Sheets'))),
    );

    expect(about(r, 'Sheets').detail).toContain('Chain: "Filter" -> "Sheets".');
  });

  it('keeps steps apart when an export repeats an id', () => {
    const raw = wf('t', [hook(), filter(), sheets()].map((n) => ({ ...n, id: 'same' })),
      merge(fan('Webhook', 'Filter'), fan('Filter', 'Sheets')));

    expect(about(analyze(raw), 'Sheets').severity).toBe('critical');
    expect(classifyNodes(raw).map((n) => n.id)).toEqual(['Webhook', 'Filter', 'Sheets']);
  });
});

describe('Make', () => {
  const trigger = { id: 1, module: 'gateway:CustomWebHook' };
  const step = (id: number, module: string, extra: Json = {}) => ({ id, module, ...extra });
  const addRow = (id: number, extra: Json = {}) => step(id, 'google-sheets:addRow', extra);
  const record = (id: number, extra: Json = {}) => step(id, 'airtable:ActionCreateRecord', extra);
  const message = (id: number, extra: Json = {}) => step(id, 'slack:CreateMessage', extra);
  const when = (name: string) => ({ filter: { name, conditions: [[{ a: '{{1.type}}', b: 'a', o: 'text:equal' }]] } });
  const router = (routes: Json[][], parameters?: Json) =>
    step(2, 'builtin:BasicRouter', { routes: routes.map((flow) => ({ flow })), parameters });
  const scenario = (...flow: Json[]) => ({ name: 'm', flow: [trigger, ...flow] });

  const sheet = 'Add Row (google sheets)';
  const airtable = 'Action Create Record (airtable)';
  const slackLabel = 'Create Message (slack)';

  it('flags a filter on the link in front of the only write', () => {
    const r = analyze(scenario(addRow(2, when('Only paid'))));

    expect(about(r, sheet).severity).toBe('critical');
    expect(about(r, sheet).ifItGoesQuiet).toContain('The filter "Only paid" can match nothing.');
    expect(about(r, sheet).detail).toContain(`Chain: the filter "Only paid" -> "${sheet}".`);
  });

  it('ignores a filter with no conditions, which only names the link', () => {
    const r = analyze(scenario(addRow(2, { filter: { name: 'Label only', conditions: [] } })));

    expect(flagged(r)).toEqual([]);
  });

  it('is quiet about a router whose routes have no filter: both always run', () => {
    expect(flagged(analyze(scenario(router([[addRow(3)], [record(4)]]))))).toEqual([]);
  });

  it('flags each filtered route of a router with no fallback', () => {
    const r = analyze(scenario(router([[addRow(3, when('A'))], [record(4, when('B'))]])));

    expect(flagged(r)).toEqual([airtable, sheet]);
    expect(about(r, airtable).ifItGoesQuiet).toContain('The filter "B" can match nothing.');
  });

  it('is quiet when a router with a fallback writes on every route', () => {
    const r = analyze(scenario(router([[addRow(3, when('A'))], [record(4)]], { else: 1 })));

    expect(flagged(r)).toEqual([]);
  });

  it('does not trust a fallback route that has conditions of its own', () => {
    const r = analyze(scenario(router([[addRow(3, when('A'))], [record(4, when('B'))]], { else: 1 })));

    expect(flagged(r)).toEqual([airtable, sheet]);
  });

  it('counts an alert on the fallback route as covering the filtered one', () => {
    const raw = scenario(router([[addRow(3, when('A'))], [message(4)]], { else: 1 }));
    const r = analyze(raw);

    expect(roles(raw)[slackLabel]).toBe('alert');
    expect(flagged(r)).toEqual([sheet]);
    expect(about(r, sheet).detail).toContain(`reaches "${slackLabel}"`);
    expect(guarded(r)).toEqual([sheet]);
  });

  it('flags a write on the fallback route when nothing else writes', () => {
    const r = analyze(scenario(router([[step(3, 'util:SetVariable2', when('A'))], [record(4)]], { else: 1 })));

    expect(about(r, airtable).ifItGoesQuiet).toContain('leaving nothing for the fallback route');
  });

  const ifElse = (...branches: Json[]) => step(2, 'builtin:BasicIfElse', { branches });
  const condition = (...flow: Json[]) => ({ type: 'condition', flow });
  const otherwise = (...flow: Json[]) => ({ type: 'else', flow });

  it('is quiet when an if-else writes on every branch', () => {
    expect(flagged(analyze(scenario(ifElse(condition(addRow(3)), otherwise(record(4))))))).toEqual([]);
  });

  it('flags the writes of an if-else with no else branch', () => {
    const r = analyze(scenario(ifElse(condition(addRow(3)), condition(record(4)))));

    expect(flagged(r)).toEqual([airtable, sheet]);
  });

  it('says why an else branch gets nothing', () => {
    const r = analyze(scenario(ifElse(condition(step(3, 'util:SetVariable2')), otherwise(record(4)))));

    expect(about(r, airtable).ifItGoesQuiet).toContain('leaving nothing for the else branch');
  });

  it('reads module ids that carry the Action and Trigger prefixes', () => {
    const raw = {
      name: 'm',
      flow: [
        step(1, 'airtable:TriggerWatchRecords'),
        step(2, 'airtable:ActionSearchRecords'),
        step(3, 'google-sheets:filterRows'),
        step(4, 'airtable:ActionUpdateRecords'),
        step(5, 'google-sheets:action-add-a-row'),
        step(6, 'google-email:ActionSendEmail'),
      ],
    };

    expect(classifyNodes(raw).map((n) => n.role)).toEqual(['trigger', 'read', 'read', 'write', 'write', 'write']);
  });

  it('counts an HTTP request as a write only when its method sends something', () => {
    const request = (id: number, module: string, method: string) => step(id, module, { mapper: { method } });
    const raw = scenario(
      request(2, 'http:ActionSendData', 'get'),
      request(3, 'http:ActionSendData', 'post'),
      request(4, 'http:MakeRequest', 'PATCH'),
      request(5, 'http:ActionGetFile', 'get'),
    );

    expect(classifyNodes(raw).map((n) => n.role)).toEqual(['trigger', 'other', 'write', 'write', 'other']);
  });

  it('does not read getting one record as a search', () => {
    const raw = scenario(step(2, 'airtable:ActionGetRecord'), addRow(3));

    expect(flagged(analyze(raw))).toEqual([]);
  });

  it('does not treat a message on a fallback route with conditions as an alert', () => {
    const raw = scenario(router([[addRow(3, when('A'))], [message(4, when('B'))]], { else: 1 }));

    expect(roles(raw)[slackLabel]).toBe('write');
  });

  it('names a filter that has no name by the step behind it', () => {
    const r = analyze(scenario(addRow(2, { filter: { conditions: [[{ a: '{{1.type}}', o: 'exist' }]] } })));

    expect(about(r, sheet).ifItGoesQuiet).toContain('An unnamed filter can match nothing.');
    expect(about(r, sheet).detail).toContain(`Chain: an unnamed filter before "${sheet}" -> "${sheet}".`);
  });
});
