# Reading The Token And Cost Summary

Codex Cost Lens appears in the assistant message `Hooks summary` tooltip. Hover
the anchor-shaped Hooks icon under the assistant message and read the `Stop`
line.

## Example

```text
Codex Cost Lens:
Total: 2.0M tokens | $2.05 est
Biggest source: old chat carried forward 1.9M (93%)
Spend by source: old chat carried forward $0.9433/1.9M | new prompt/files/tools $0.6048/96K | assistant answer $0.2594/51K
Actions observed: docs lookup 54K (~$0.21) | file/log reads 19K (~$0.08)
Largest tool result: Bash: tail -n 80 ... | 19.2K est tokens
Tool activity: 35 tool calls: Bash x20, apply_patch x8, mcp__docs x7
Suggestion: compact/new chat to drop old context; narrow docs queries and fetch exact sections after search
Note: action estimates explain the Total; they are not extra charges
```

## Fields

`2.0M tokens`

Total tokens reported by Codex `token_count` events for this task.

`$2.05 est`

Estimated cost. This is not a billing record.

`biggest source`

The largest cost driver for this task, translated into plain language. Common
values:

- `old chat carried forward`: previous conversation context dominates.
- `new prompt/files/tools`: new prompt text, file reads, and tool results
  dominate.
- `model reasoning`: the model spent a lot on reasoning.
- `assistant answer`: the final answer is long.

`spend by source`

A plain-language cost split. It keeps the technical accounting underneath, but
the default UI uses user-facing labels:

- `old chat carried forward`: cached conversation context.
- `new prompt/files/tools`: fresh user input plus new file/tool evidence.
- `assistant answer`: visible assistant output.
- `model reasoning`: reasoning output reported by Codex.

`largest tool result`

The noisiest observed tool call by local tokenizer-style estimate. This is not a
separate billable item. It points to output that probably entered the model
context and increased later input/context costs.

`actions observed`

Local behavior buckets derived from actual observed tool calls. This is meant to
be more understandable than raw tool names. Common buckets:

- `docs lookup`: OpenAI docs or other documentation lookups.
- `browser`: browser navigation, screenshots, clicks, or page inspection.
- `file search/list`: commands such as `rg`, `grep`, `find`, `ls`, or `tree`.
- `file/log reads`: commands such as `cat`, `sed`, `head`, `tail`, `jq`, or
  `nl`.
- `file edits`: `apply_patch` and related edit operations.
- `tests`: test commands such as `pytest`, `npm test`, `go test`, or `cargo
  test`.
- `checks/builds`: build, lint, typecheck, or compile commands.
- `git inspection`: `git diff`, `git show`, `git log`, or status-style checks.
- `local inspection`: metadata, database, or binary inspection commands such as
  `sqlite3`, `plutil`, `strings`, `file`, or `du`.

The dollar values under `actions` are local input-impact estimates and are
already included in the total. They are not separate charges.

`tool activity`

A compact summary of what this turn did, grouped by tool type. This helps
interpret Desktop's `Ran` count. For example, `35 tool calls: Bash x20,
apply_patch x8, mcp__docs x7` means the current task spent most of its tool
activity on shell commands, file edits, and docs lookups.

`suggestion`

One or two practical suggestions for the next turn.

`note`

A reminder that action estimates explain parts of `Total`; they are not extra
charges added on top.

## How To Reduce Token Usage

When `cached input` dominates:

- Start a fresh chat for unrelated work.
- Compact after long debugging sessions.
- Avoid carrying old task context into a new task.

This is mostly about the existing chat history, not the number of hooks that ran
inside the current task. A high `Ran` count can make the current task busy, but
`cached input` usually means old conversation, prior tool results, and previous
assistant messages are still being carried into the next model request.

When `Ran` is high:

- Treat it as a signal that the current workflow had many tool/hook events.
- Check the `activity` field to see which tool types dominated.
- Add a checkpoint before continuing.
- Ask Codex to summarize what changed, what was verified, and what remains.
- Compact or start a new chat only if the old history is no longer needed.

For more detail, set:

```text
CODEX_COST_LENS_HOOK_REPORT=full
```

Full mode adds an `Activity summary` section with tool-call counts and estimated
token footprint by tool type. It also adds a `Behavior cost estimates` section
that explains token footprint by user-facing behavior.

When `docs lookup` dominates:

- Use narrower search queries.
- Lower result limits.
- Once you find the right page, fetch the exact section instead of searching
  again.

When `browser` dominates:

- Reuse the current page state.
- Capture targeted screenshots or DOM snippets instead of broad page dumps.
- Avoid repeated navigation when one inspected page is enough.

When a tool output dominates:

- Use `rg` to search before reading a file.
- Read small ranges with `sed -n`.
- Use `head` or `tail` with low limits.
- For JSONL logs, use `jq` or `rg` to select only relevant fields.
- For diffs, start with `git diff --stat`, then inspect specific files.

When `reasoning output` dominates:

- Use high reasoning only for hard planning or diagnosis.
- Use lower reasoning for simple checks.

When `assistant output` dominates:

- Ask for concise answers.
- Ask for only the changed files or the final commands.

## Good Tool Patterns

Prefer targeted output:

```bash
rg -n "error|failed|exception" app.log | head -n 40
```

Read a small file range:

```bash
rg -n "function buildReport|compactReport" scripts/cost-report.js
sed -n '1200,1290p' scripts/cost-report.js
```

Filter JSONL before showing it to Codex:

```bash
jq -r 'select(.stage=="report_ready") | .detail.report_preview' hook-events.jsonl | tail -n 3
```

Inspect diffs in layers:

```bash
git diff --stat
git diff --unified=3 -- path/to/file
```

Avoid unbounded output:

```bash
cat huge.log
tail -n 1000 hook-events.jsonl
git diff
```
