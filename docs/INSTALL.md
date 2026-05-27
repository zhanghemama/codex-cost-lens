# Installing And Enabling Codex Cost Lens

This plugin is meant to run as a local personal Codex plugin.

## Requirements

- Codex Desktop or a Codex build with hook support.
- Node.js available as `node` on the PATH used by Codex.
- A readable local Codex data directory, normally `~/.codex`.
- Network access is optional. It is used only to refresh cached OpenAI pricing.

No OpenAI API key is required by this plugin.

## Install

Place the plugin directory here:

```text
~/plugins/codex-cost-lens
```

The plugin directory must contain:

```text
.codex-plugin/plugin.json
hooks/hooks.json
hooks.json
scripts/cost-report.js
README.md
docs/
```

`hooks/hooks.json` is the main hook configuration. The root `hooks.json` is kept
for compatibility with older local plugin experiments.

## Enable In Codex Desktop

1. Restart Codex Desktop after installing or updating the plugin.
2. Open the project where you want to use it.
3. Open the plugin or hooks management UI.
4. Enable `codex-cost-lens`.
5. Confirm these hooks are enabled:

```text
PreToolUse
PostToolUse
Stop
```

## Start Using It

There is no separate daemon or command to start.

After the plugin is enabled, run any Codex task. At the end of the task, the
`Stop` hook computes the report and sends it to Codex Desktop.

To view it:

1. Wait for the assistant reply to finish.
2. Move your mouse over the assistant message footer.
3. Hover the anchor-shaped Hooks icon.
4. Read the `Stop` line in the `Hooks summary` tooltip.

## Verify From A Shell

From the plugin directory:

```bash
node --check scripts/cost-report.js
node scripts/cost-report.js
```

The first command checks JavaScript syntax. The second prints a report for the
latest local Codex thread.

## Updating The Plugin

After editing plugin files, restart Codex Desktop or make sure the installed
plugin cache has the updated files. A fresh chat is the cleanest way to verify
the new hook behavior.

## Troubleshooting

If no Hooks icon appears:

- Confirm the project trusts hooks.
- Confirm `PreToolUse`, `PostToolUse`, and `Stop` are enabled.
- Restart Codex Desktop.
- Run a task that actually completes; the summary is emitted at `Stop`.

If pricing looks unavailable:

- The plugin will still work.
- It falls back to a local blended estimate.
- Set `CODEX_COST_LENS_USE_OFFICIAL_PRICING=0` if you want to skip pricing
  refreshes entirely.

Diagnostics can be enabled only for troubleshooting:

```text
CODEX_COST_LENS_DIAGNOSTICS=1
```

Leave diagnostics disabled for normal use.
