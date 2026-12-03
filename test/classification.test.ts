import { describe, it, expect } from 'vitest';
import { analyze, classifyNodes } from '../src/index.js';
import { wf, node, fan, iff, merge, hourlyTrig, type Json } from './helpers.js';

type Result = ReturnType<typeof analyze>;

const hook = () => node('Webhook', 'n8n-nodes-base.webhook');
const sheets = (name = 'Sheets') =>
  node(name, 'n8n-nodes-base.googleSheets', { parameters: { operation: 'append' } });
const filter = () => node('Filter', 'n8n-nodes-base.filter');
const of = (type: string, parameters: Json = {}, extra: Json = {}) =>
  node('Step', `n8n-nodes-base.${type}`, { parameters, ...extra });

const about = (r: Result, label: string) =>
  r.findings.find((f) => f.checkId === 'zero-write' && f.nodeLabel === label)!;
const flagged = (r: Result) =>
  r.findings.filter((f) => f.checkId === 'zero-write' && f.nodeId).map((f) => f.nodeLabel).sort();
const roleOf = (step: Json) => classifyNodes(wf('t', [step]))[0]!.role;

/** Webhook -> Filter -> Sheets: the one quiet write every case here is measured on. */
const quiet = (nodes: Json[] = [], connections: Json = {}, settings: Json = {}, trigger = hook()) =>
  wf(
    't',
    [trigger, filter(), sheets(), ...nodes],
    merge(fan(trigger.name, 'Filter'), fan('Filter', 'Sheets'), connections),
    settings,
  );

describe('what lowers the severity of a quiet write', () => {
  it('is critical with nothing around it', () => {
    expect(about(analyze(quiet()), 'Sheets').severity).toBe('critical');
  });

  it('does not count an error workflow: an empty run raises no error', () => {
    const finding = about(analyze(quiet([], {}, { errorWorkflow: 'abc' })), 'Sheets');

    expect(finding.severity).toBe('critical');
    expect(finding.howToCheck).toContain('Nothing in this workflow would surface an empty run');
    expect(finding.howToCheck).toContain('an empty run raises no error');
  });

  it('does not count a message behind an Error Trigger, which is an alert and not a data write', () => {
    const raw = quiet(
      [node('On error', 'n8n-nodes-base.errorTrigger'), node('Slack', 'n8n-nodes-base.slack')],
      fan('On error', 'Slack'),
    );
    const finding = about(analyze(raw), 'Sheets');

    expect(classifyNodes(raw).find((n) => n.label === 'Slack')!.role).toBe('alert');
    expect(finding.severity).toBe('critical');
    expect(finding.ifItGoesQuiet).toContain('only write');
  });

  it('does not count a message on an error output', () => {
    const request = node('Fetch', 'n8n-nodes-base.httpRequest', { onError: 'continueErrorOutput' });
    const raw = wf(
      't',
      [hook(), request, filter(), sheets(), node('Slack', 'n8n-nodes-base.slack')],
      merge(fan('Webhook', 'Fetch'), fan('Fetch', 'Filter', 'Slack'), fan('Filter', 'Sheets')),
    );

    expect(about(analyze(raw), 'Sheets').severity).toBe('critical');
  });

  it('counts an alert that a run without errors can get to', () => {
    const raw = quiet(
      [iff('IF'), node('Slack', 'n8n-nodes-base.slack')],
      merge(fan('Webhook', 'IF'), fan('IF', null, 'Slack')),
    );
    const finding = about(analyze(raw), 'Sheets');

    expect(finding.severity).toBe('medium');
    expect(finding.howToCheck).toContain('sends an alert from at least one branch');
  });

  it('counts a schedule, and says it tells nobody about an empty run', () => {
    const finding = about(analyze(quiet([], {}, {}, hourlyTrig())), 'Sheets');

    expect(finding.severity).toBe('medium');
    expect(finding.howToCheck).toContain('nothing here tells anyone about it');
  });
});

describe('n8n steps', () => {
  it('does not read Respond to Webhook as a trigger that hides what is upstream', () => {
    const raw = wf(
      't',
      [hook(), filter(), node('Respond', 'n8n-nodes-base.respondToWebhook'), sheets()],
      merge(fan('Webhook', 'Filter'), fan('Filter', 'Respond'), fan('Respond', 'Sheets')),
    );

    expect(classifyNodes(raw).find((n) => n.label === 'Respond')!.role).toBe('other');
    expect(about(analyze(raw), 'Sheets').severity).toBe('critical');
  });

  it.each([
    ['gmail', {}],
    ['gmail', { resource: 'message' }],
    ['microsoftOutlook', {}],
    ['microsoftTeams', { resource: 'channelMessage' }],
    ['microsoftTeams', { resource: 'chatMessage', operation: 'create' }],
    ['sendGrid', { resource: 'mail' }],
    ['sendInBlue', {}],
    ['mattermost', {}],
  ])('reads %s %j, left at its default, as a message', (type, parameters) => {
    const raw = wf('t', [hook(), iff('IF'), sheets(), of(type, parameters)],
      merge(fan('Webhook', 'IF'), fan('IF', 'Sheets', 'Step')));

    expect(classifyNodes(raw).find((n) => n.label === 'Step')!.role).toBe('alert');
    expect(about(analyze(raw), 'Sheets').severity).toBe('low');
  });

  it.each([
    ['slack', { resource: 'channel', operation: 'history' }],
    ['slack', { resource: 'user' }],
    ['discord', { resource: 'message', operation: 'getAll' }],
    ['telegram', { resource: 'file' }],
    ['whatsApp', { resource: 'media', operation: 'mediaUrlGet' }],
    ['googleSheets', {}],
  ])('does not read %s %j as a write', (type, parameters) => {
    expect(roleOf(of(type, parameters))).toBe('read');
  });

  it.each([
    ['googleSheets', {}],
    ['slack', { resource: 'channel', operation: 'history' }],
  ])('flags what follows a %s list that can come back empty', (type, parameters) => {
    const raw = wf('t', [hook(), of(type, parameters), sheets()],
      merge(fan('Webhook', 'Step'), fan('Step', 'Sheets')));

    expect(about(analyze(raw), 'Sheets').severity).toBe('critical');
  });

  /** Is what hangs off this output of `step` read as its error output? */
  const errorOutput = (type: string, parameters: Json, index: number, typeVersion = 3) => {
    const outputs = Array.from({ length: index + 1 }, (_, i) => (i === index ? 'Slack' : null));
    const raw = wf('t', [hook(), of(type, parameters, { onError: 'continueErrorOutput', typeVersion }),
      node('Slack', 'n8n-nodes-base.slack')], merge(fan('Webhook', 'Step'), fan('Step', ...outputs)));
    return classifyNodes(raw).find((n) => n.label === 'Slack')!.role === 'alert';
  };

  it.each([
    ['convertToFile', {}, 1],
    ['set', {}, 1],
    ['splitInBatches', {}, 2],
    ['switch', { rules: { values: [{}, {}] } }, 2],
    ['textClassifier', { categories: { categories: [{}, {}, {}] } }, 3],
    ['sentimentAnalysis', {}, 3],
  ])('finds the error output of %s %j at index %i', (type, parameters, index) => {
    expect(errorOutput(type, parameters, index)).toBe(true);
    expect(errorOutput(type, parameters, index - 1)).toBe(false);
  });

  it('reads every output as regular when more are wired than it can account for', () => {
    const raw = wf('t', [hook(), of('somethingElse', {}, { onError: 'continueErrorOutput' }),
      node('Slack', 'n8n-nodes-base.slack')], merge(fan('Webhook', 'Step'), fan('Step', null, 'Slack', 'Slack')));

    expect(classifyNodes(raw).find((n) => n.label === 'Slack')!.role).toBe('write');
  });

  const conn = (to: string) => ({ node: to, type: 'main', index: 0 });

  it.each([
    ['with no "main" level', [[conn('Filter')]]],
    ['as one flat list', { main: [conn('Filter')] }],
  ])('reads connections written %s, and says so', (_, written) => {
    const raw = quiet();
    raw.connections.Webhook = written;
    const r = analyze(raw);

    expect(about(r, 'Sheets').severity).toBe('critical');
    expect(r.parseNotes.join(' ')).toContain('not written the way n8n writes them');
  });

  it('adds no such note to an ordinary export', () => {
    expect(analyze(quiet()).parseNotes.join(' ')).not.toContain('not written the way');
  });
});

describe('Make modules', () => {
  const step = (id: number, module: string, extra: Json = {}) => ({ id, module, ...extra });
  const scenario = (...flow: Json[]) => ({ name: 'm', flow: [step(1, 'gateway:CustomWebHook'), ...flow] });
  const makeRole = (module: string, extra: Json = {}) => classifyNodes(scenario(step(2, module, extra)))[1]!.role;

  it.each([
    'openai-gpt-3:CreateCompletion',
    'gemini-ai:createACompletionGeminiPro',
    'anthropic-claude:createAMessage',
    'perplexity-ai:createAChatCompletion',
    'json:CreateJSON',
    'util:SetVariable2',
  ])('does not count %s as a write', (module) => {
    expect(makeRole(module)).toBe('other');
  });

  it.each([
    'google-sheets:appendRow',
    'google-docs:appendADocument',
    'supabase:insertRecord',
    'google-sheets:clearCell',
    'google-drive:moveAFile',
    'telegram:EditMessage',
    'manychat:SetSubscriberCustomField',
    'webflow:publishAnItem',
    'two-chat:WhatsappSendMessage',
  ])('counts %s as a write', (module) => {
    expect(makeRole(module)).toBe('write');
  });

  it.each([
    'google-drive:getAFile',
    'google-sheets:getCell',
    'airtable:ActionGetRecord',
    'monday:GetItem',
    'phantombuster:getAnOutput',
  ])('reads %s as fetching one thing, which cannot come back empty', (module) => {
    expect(makeRole(module)).toBe('read');
    expect(flagged(analyze(scenario(step(2, module), step(3, 'google-sheets:addRow'))))).toEqual([]);
  });

  it.each([
    'google-sheets:getSheetContent',
    'instagram-business:GetUserMedia',
    'supabase:ActionSelectRows',
    'rss:ActionReadArticles',
    'google-email:executeEmailSearchQuery',
    'airtable:ActionGetRecords',
  ])('reads %s as a search that can come back empty', (module) => {
    expect(flagged(analyze(scenario(step(2, module), step(3, 'google-sheets:addRow'))))).toEqual([
      'Add Row (google sheets)',
    ]);
  });

  it.each<[string, Json]>([
    ['builtin:BasicFeeder', {}],
    ['builtin:BasicIterator', {}],
    ['csv:ParseCSV', {}],
    ['regexp:Parser', { parameters: { continueWhenNoRes: false } }],
  ])('knows %s can leave nothing for the next step', (module, extra) => {
    const finding = about(analyze(scenario(step(2, module, extra), step(3, 'google-sheets:addRow'))), 'Add Row (google sheets)');

    expect(finding.severity).toBe('critical');
  });

  it('takes a text parser set to carry on at its word', () => {
    const parser = step(2, 'regexp:Parser', { parameters: { continueWhenNoRes: true } });

    expect(flagged(analyze(scenario(parser, step(3, 'google-sheets:addRow'))))).toEqual([]);
  });

  it('calls a data store lookup coming back empty possible, not certain', () => {
    const raw = scenario(step(2, 'datastore:GetRecord'), step(3, 'google-sheets:addRow'));

    expect(about(analyze(raw), 'Add Row (google sheets)').severity).toBe('medium');
  });

  it('reads a raw API call by its method', () => {
    const call = (method: string) => makeRole('airtable:makeApiCall', { mapper: { method } });

    expect([call('GET'), call('POST')]).toEqual(['other', 'write']);
  });

  const search = step(2, 'google-sheets:filterRows');
  const ifElse = (...branches: Json[]) => step(3, 'builtin:BasicIfElse', { branches });
  const condition = (...flow: Json[]) => ({ type: 'condition', merge: true, flow });
  const otherwise = (...flow: Json[]) => ({ type: 'else', merge: true, flow });
  const mergeStep = (extra: Json = {}) => step(6, 'builtin:BasicMerge', extra);
  const after = step(7, 'google-sheets:addRow');

  it('keeps what is upstream in view past a merge', () => {
    const raw = scenario(search, ifElse(condition(step(4, 'util:SetVariable2')), otherwise()), mergeStep(), after);

    expect(about(analyze(raw), 'Add Row (google sheets)').detail).toContain('"Filter Rows (google sheets)"');
  });

  it('does not blame an if-else for a write after its merge', () => {
    const raw = scenario(ifElse(condition(step(4, 'util:SetVariable2')), otherwise()), mergeStep(), after);

    expect(flagged(analyze(raw))).toEqual([]);
  });

  it('flags a write after the merge of an if-else with no else', () => {
    const raw = scenario(ifElse(condition(step(4, 'util:SetVariable2'))), mergeStep(), after);

    expect(flagged(analyze(raw))).toEqual(['Add Row (google sheets)']);
  });

  it('reads a filter the merge puts on a branch coming in', () => {
    const onlyBig = { name: 'Only big', conditions: [[{ a: '{{2.n}}', o: 'exist' }]] };
    const raw = scenario(
      ifElse(condition(step(4, 'util:SetVariable2'))),
      mergeStep({ filters: [onlyBig] }),
      after,
    );

    expect(about(analyze(raw), 'Add Row (google sheets)').detail).toContain('"Only big"');
  });
});
