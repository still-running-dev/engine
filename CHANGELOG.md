# Changelog

## 2.3.2

Fixes to the zero-write check. Many reports change: findings appear, disappear
and move in severity. The result shape and `schemaVersion` are the same.

### Branches

**Fixed:** a second branch counted as covering the empty case just by existing,
so an IF with its `false` output on a No-Op read as covered, in a report that
also said nothing would surface an empty run. A branch now counts only if it is
sure to end in an alert or a Stop and Error step. An error output no longer
covers an empty result.

**Fixed:** when every output of an IF, Switch, if-else or router with a
fallback route leads to a write, each write was flagged as skippable. It is no
longer, because every run writes something. A branch that only loops back to
the same choice (not ready, wait, check again) counts too.

**Fixed:** a finding now says why its own output gets nothing: the condition
being true, for a write on the `false` output; the fallback, for a write there.
"Nothing else leaves that step" is only said when nothing does.

**Fixed:** a message behind a No-Op or another message on a `false`, `else` or
error branch was reported as a skippable data write. It is an alert.

### Severity

**Changed:** an error workflow, an Error Trigger or an error output no longer
lowers a zero-write severity. An empty run raises no error, so none of them
hears about it. Only an alert a run can reach without failing, or a stated
schedule, lowers it. `howToCheck` now says which of the two there is, and no
longer says something would surface an empty run when nothing would.

### Filters that went unreported

**Fixed:** a model, memory or tool attached to an AI step hid every filter and
search upstream of it. So did a disabled step.

**Fixed:** a filter on a Make link produced no finding at all. A filter with no
conditions, which only names the link, is ignored.

**Fixed:** n8n exports that repeat a node id had those steps folded into one.
Step names are used as ids for such an export, including by `classifyNodes()`.

### n8n classification

These change `classifyNodes()` roles as well as findings.

**Fixed:** an export leaves out a node's default operation, so a default Gmail,
Outlook, Teams, SendGrid or Brevo send was not a write, and a default Google
Sheets read was not a search.

**Fixed:** sends from Outlook, Teams, SendGrid, Brevo, Mailgun, Mattermost,
Google Chat and other messaging nodes were not recognised as writes.

**Fixed:** fetching one thing (a Slack or Telegram "get") was read as a send,
and fetching a list (Slack history, Discord members) was not read as a search.

**Fixed:** Respond to Webhook was read as a trigger, which hid every filter
upstream of it.

**Fixed:** the error output of a step with more than one regular output, and of
several AI nodes, was read as a normal route.

**Fixed:** a connections map with a level missing crashed `analyze()`. It is
read as far as it can be, with a parse note.

### Make classification

These change `classifyNodes()` roles as well as findings.

**Fixed:** older module ids (`airtable:ActionCreateRecord`,
`airtable:TriggerWatchRecords`) and `google-sheets:filterRows` were not
recognised.

**Fixed:** an HTTP request module is a write when its method is POST, PUT or
PATCH.

**Fixed:** `slack:CreateMessage` was read as creating a record, so it never
counted as a message.

**Fixed:** AI completions and data converters (OpenAI, Gemini, Create JSON, set
variable) counted as writes.

**Fixed:** appending, inserting, clearing, moving, editing, publishing and
several send modules did not count as writes.

**Fixed:** a module that fetches one thing (get a file, a cell, a record, a
variable) was read as a search that can come back empty. Modules that fetch a
list still are, including ones that were missed.

**Fixed:** the Iterator under its `builtin:BasicIterator` id, CSV Parse CSV and
a text parser set to stop on no match are now reported as able to leave nothing
for the next step. A data store "get a record" is reported as possibly empty.

**Fixed:** everything upstream of an if-else was lost after its merge module,
including the merge's own filters.

**Fixed:** a router with no fallback route was reported as able to filter
everything out even when no route had a filter. The filters themselves are now
what is reported.

## 2.3.1

**Fixed:** a zero-write finding's "Chain:" listed its steps in the order the
check ranked them, not the order a run reaches them. Code -> Filter -> write
read as `"Filter" -> "Code" -> "write"`. Same steps; now in path order.

**Fixed:** a published Make template (`{ blueprint, controller, scheduling }`)
was named "Untitled scenario". Its name, under `controller.name`, is now used
when the blueprint itself has none.

## 2.3.0

**Added:** the provider expiry table the credential-expiry check reads, as
`PROVIDERS`, with `resolveProvider(rawType, platform)` and the `Provider`,
`ExpiryRule`, `CredentialRef` and `AuthKind` types. This is for consumers that
see a real credential fail and want to say what that provider's tokens
usually do: stillrunning-api forecasts expiry from it.

- Each rule now carries its `window` as numbers too: `windowSeconds` (the
  longest the rule lets the credential live) and `countsFrom` (`'issued'` or
  `'last-use'`). Both are `null` when the window has no fixed length
  ("never", "indefinite", a policy the export can't show). The wording is
  unchanged.
- The table is frozen, since `analyze()` reads the same objects. A finding's
  `sources` is now its own copy rather than the table's array.
- `classifyNodes()` lists each step's `credentials`: the raw type, the
  provider it matched (`providerId`, or `null`), the auth kind and the
  connection's name. A consumer can map a failing step to its provider
  without parsing the export again.

**Added:** `analyze()` and `classifyNodes()` accept the body Make's API
returns for a scenario's blueprint, `{ code, response: { blueprint,
scheduling } }`, as it comes. The schedule next to the blueprint is read, so
such an input doesn't get the "no scheduling block" note.

## 2.2.0

**Added:** `classifyNodes(input)`, which returns every step of a workflow as
`{ id, label, role, disabled, terminal }`, from the same parse and the same
classification tables `analyze()` uses. The `NodeRole` and `ClassifiedNode`
types are exported with it.

- `role` is the step's role (`'trigger'`, `'write'`, `'read'`, `'gate'`,
  `'transform'`, `'loop'`, `'alert'`, `'error-handler'`, `'note'`,
  `'other'`). A `'write'` is a data write, the same set the zero-write check
  reasons about: a message sent only on a false, else or error branch comes
  back as `'alert'`.
- For n8n, `label` is the node's `name`, the key n8n uses in `connections`
  and in an execution's run data.
- `terminal` marks the enabled steps nothing enabled runs after (a disabled
  step in between passes its input on, so it doesn't end the path).

This is for consumers that watch real runs. stillrunning-api uses it to count
the items a run wrote: the items its write steps output, or, with no write
step, what reached the end of the workflow. It throws on the same input
`analyze()` rejects.

**Fixed:** an n8n node set to `onError: 'continueErrorOutput'` gets an error
output after its regular ones, and that output was read as a regular one. It
is now an error route for an IF (its third output) and for a write or read
step (its second). For other nodes (Switch, loops, community nodes) the
export doesn't say how many regular outputs there are, so nothing changes.
This affects `analyze()` too: a message sent from a write step's error output
is an alert, so the zero-write check no longer reports it as a write that can
be skipped, and a step reached only through an error output is off the
normal path.

## 2.1.0

**Added:** a command-line interface, shipped in this same package as the
`still-running` bin (not a separate package):

- `still-running <file.json>` analyses one file; `still-running <directory>`
  analyses every `.json` file in it, recursively.
- Human output is grouped by severity and, for every finding, includes the
  route through the graph that skips the write — the thing that makes a
  finding checkable instead of just asserted.
- `--json` emits a documented, stable `{ schemaVersion, cliVersion, results }`
  shape. A directory run reports a file that failed to parse as its own
  result, with the reason, rather than aborting the whole run.
- `--min-severity=LEVEL` filters what's shown; `--fail-on=LEVEL` is the only
  thing that makes the exit code non-zero — it is otherwise always `0`, so
  this can sit in CI without breaking a pipeline.
- `still-running --version --verify` prints the package version,
  `SCHEMA_VERSION`, and the sha256 of the compiled engine — the same three
  values the footer at stillrunning.dev prints, so the CLI and the hosted
  tool can be checked against each other.

The CLI has zero runtime dependencies (argument parsing is `node:util`'s
`parseArgs`; colour is a handful of ANSI codes), and CI now fails the build
if anything under `src/` imports `node:http`, `node:https`, `node:net`, or
`node:dns` — enforcing the "no network" claim above instead of just stating it.

Repository renamed from `Workflow-Health-Check` to `engine` (still under the
`still-running-dev` organisation). **The npm package name is unchanged** —
it is still, and will remain, `@still-running/health-check`. If you depend on
this package, there is nothing to migrate.

## 2.0.0

First release from this repo — moved out of the `stillrunning` monorepo
(`packages/health-check`) so it can be the shared engine behind the CLI, the
n8n node, and the free tools without dragging that monorepo along.

**Breaking: the public API is now frozen to exactly what the package name
promises.** `index.ts` exports only:

- `analyze()`
- `Finding`, `Severity`, `Platform` (types)
- `SCHEMA_VERSION`

Everything else that `1.0.x` exported is removed from the public surface:

- `UnknownFormatError` — still thrown by `analyze()` on unrecognized input,
  still has `.name === 'UnknownFormatError'`, just no longer an exported
  class. Check the name, not `instanceof`.
- `parseWorkflow` — internal now; `analyze()` is the only public entry point.
- `AnalysisResult`, `Protection`, `Workflow`, `WorkflowNode`, `CredentialRef`
  (types) — derive what you need from `ReturnType<typeof analyze>` if you
  were importing these for typing a consumer.
- `PROVIDERS` — the credential-expiry provider table is now purely internal.

After this release, removing an export is a breaking change forever. Nothing
in this list is coming back without a new major version.

**Added:** every `analyze()` result now carries `schemaVersion` (currently
`1`, exported as `SCHEMA_VERSION`), so a consumer that stores findings can
tell which shape they were produced under instead of assuming today's.

No analysis logic changed in this release — every check's behavior and every
finding's content is identical to `1.0.1`.

## 1.0.1 / 1.0.0

Published from inside the `stillrunning` monorepo, under the
`AliAlsamraay` GitHub account. See git history there for anything predating
the move.
