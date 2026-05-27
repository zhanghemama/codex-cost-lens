# Codex Cost Lens

Codex Cost Lens is a local Codex plugin that shows an estimated token and cost
summary after each Codex task. It is designed to answer three questions without
leaving Codex:

- How much did this turn probably cost?
- Which token bucket or tool output made it expensive?
- What should I do next time to reduce token usage?

The plugin runs only local hooks. It does not call a model to generate the
summary.

## Quick Start

1. Put this plugin at:

```text
~/plugins/codex-cost-lens
```

2. Open Codex Desktop and install or enable `codex-cost-lens` from your personal
   plugins.
3. Open a project chat and confirm these hooks are enabled:

```text
PreToolUse
PostToolUse
Stop
```

4. Start a new chat or run any Codex task. After the assistant finishes, hover
   the anchor-shaped Hooks icon under the assistant message.

You should see a `Hooks summary` tooltip with a `Stop` line that starts with
`Codex Cost Lens`.

Detailed setup is in [docs/INSTALL.md](docs/INSTALL.md).

## Example Output

```text
Codex Cost Lens:
Total: 128.4K tokens | $0.34 est
Biggest source: old chat carried forward 90.1K (70%)
Spend by source: old chat carried forward $0.04/90.1K | assistant answer $0.21/31.4K | new prompt/files/tools $0.08/6.9K
Actions observed: docs lookup 54K (~$0.12) | file/log reads 19K (~$0.04)
Largest tool result: Bash: rg token_count | 12.3K est tokens
Tool activity: 8 tool calls: Bash x5, apply_patch x2, mcp__docs x1
Suggestion: compact/new chat to drop old context; narrow docs queries and fetch exact sections after search
Note: action estimates explain the Total; they are not extra charges
```

Short version:

- `biggest source`: the largest cost driver in plain language.
- `spend by source`: where the estimate went, such as old chat, new
  prompt/files/tools, assistant answer, or model reasoning.
- `actions observed`: local behavior buckets such as docs lookup, browser,
  file/log reads, file edits, tests, git inspection, or build checks.
- `largest tool result`: the noisiest observed tool call, estimated locally.
- `tool activity`: a short count of what this turn did, grouped by tool type.
- `suggestion`: one or two practical ways to reduce future token usage.
- `note`: action costs are explanatory estimates inside the total, not extra
  billable line items.

Full field explanations are in [docs/OUTPUT.md](docs/OUTPUT.md).

## How It Works

The hooks are configured in [hooks/hooks.json](hooks/hooks.json):

- `PreToolUse` records compact metadata about tool input.
- `PostToolUse` records compact metadata about tool output.
- `Stop` reads Codex transcript `token_count` events and emits the cost summary.

The script reads the same local token accounting shape surfaced by Codex
transcripts:

- `payload.type == "token_count"`
- `info.last_token_usage`
- `info.total_token_usage`
- `input_tokens`
- `cached_input_tokens`
- `output_tokens`
- `reasoning_output_tokens`
- `total_tokens`

Tool attribution is a local tokenizer-style estimate. The turn total comes from
Codex `token_count` events.

## Privacy And Safety

Normal use does not write diagnostic logs.

The plugin stores compact tool attribution metadata under:

```text
~/.cache/codex-cost-lens/tool-attribution/
```

It stores:

- tool name and tool call id
- truncated command or file label
- path hints
- character, line, byte, and local token estimates
- a short SHA-256 sample hash

It does not store full tool output, file contents, command output, API keys, or
model responses.

More details are in [docs/PRIVACY.md](docs/PRIVACY.md).

## Configuration

Show a detailed multiline report:

```text
CODEX_COST_LENS_HOOK_REPORT=full
```

The default Desktop hook report is `compact`. Full mode keeps the more technical
token buckets for troubleshooting.

Disable the in-Codex hook hint:

```text
CODEX_COST_LENS_HOOK_REPORT=off
```

Keep `systemMessage` output but suppress the Desktop-visible Stop entry:

```text
CODEX_COST_LENS_DESKTOP_VISIBLE=0
```

Disable official pricing lookup and use the local blended fallback:

```text
CODEX_COST_LENS_USE_OFFICIAL_PRICING=0
```

Override pricing manually:

```text
CODEX_COST_LENS_INPUT_USD_PER_M=...
CODEX_COST_LENS_CACHED_INPUT_USD_PER_M=...
CODEX_COST_LENS_OUTPUT_USD_PER_M=...
CODEX_COST_LENS_REASONING_OUTPUT_USD_PER_M=...
```

Enable troubleshooting diagnostics only when needed:

```text
CODEX_COST_LENS_DIAGNOSTICS=1
```

Diagnostics are off by default.

## Manual Check

Run this from the plugin directory:

```bash
node scripts/cost-report.js
```

It prints a report for the latest local Codex thread found in
`~/.codex/state_5.sqlite`. The manual check also defaults to the compact report;
set `CODEX_COST_LENS_REPORT=full` when you need the troubleshooting view.

## Notes

- Dollar values are estimates, not billing records.
- Official pricing is fetched from OpenAI's pricing page when available and
  cached locally for 24 hours.
- If pricing cannot be fetched or the model is not listed, the plugin falls back
  to `CODEX_COST_LENS_PRICE_PER_MILLION_USD`, defaulting to `$2.65 / 1M tokens`.
- The Hooks summary location is a Codex Desktop UI implementation detail. The
  plugin emits supported hook output fields, but Desktop currently shows them in
  the assistant message Hooks tooltip.
