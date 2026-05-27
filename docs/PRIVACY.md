# Privacy And Sensitive Information

Codex Cost Lens is local-first. It does not send tool contents or logs to a
separate service.

## Normal Operation

Normal operation does not write diagnostic JSONL logs.

The plugin reads local Codex transcript metadata to find `token_count` events.
It also records compact tool attribution metadata under:

```text
~/.cache/codex-cost-lens/tool-attribution/
```

This metadata is used to identify noisy tool calls.

## What Is Stored

The tool attribution cache stores:

- tool name
- tool call id
- truncated command or file label
- path hints
- character count
- line count
- byte count
- local token estimate
- short SHA-256 hash of a small sample

## What Is Not Stored

The plugin does not store:

- full tool output
- full file contents
- full command output
- model responses
- API keys
- bearer tokens
- cookies
- private keys

## Diagnostics

Diagnostics are disabled by default.

If you set:

```text
CODEX_COST_LENS_DIAGNOSTICS=1
```

the plugin writes local troubleshooting files under the plugin data directory.
Those files can include metadata such as event names, session ids, turn ids,
transcript paths, parsed token usage, and short report previews.

Do not enable diagnostics for normal use.

## Pricing Lookup

By default, the plugin may fetch OpenAI's public pricing page and cache parsed
rates locally. It does not send transcript contents as part of that request.

Disable pricing lookup with:

```text
CODEX_COST_LENS_USE_OFFICIAL_PRICING=0
```

## Sensitive Information Review

Before publishing or sharing the plugin, scan the plugin directory for secrets
and local-only paths. Example:

```bash
rg -n -I --hidden --glob '!.git' \
  '(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|OPENAI_API_KEY\s*=|AWS_ACCESS_KEY_ID\s*=|AWS_SECRET_ACCESS_KEY\s*=|BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY)' .
```

Expected result for this plugin source: no matches.
