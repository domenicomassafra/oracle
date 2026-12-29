---
title: Quickstart
description: "From install to first Oracle consult in five minutes — pick API or browser mode, send a bundle, replay the session."
---

This walks through the minimum to get a useful answer back. If you haven't installed Oracle yet, start with [Install](install.md).

## 1. Pick a mode

| Mode    | When to use it                                                 | What you need                             |
| ------- | -------------------------------------------------------------- | ----------------------------------------- |
| API     | You have an API key and want reliability + multi-model.        | `OPENAI_API_KEY` (or Gemini / Anthropic). |
| Browser | You have a signed-in ChatGPT, Gemini, Claude, or Grok account. | Chrome on macOS / Linux / Windows.        |
| Render  | Air-gapped review, paste into the model of your choice.        | Just Oracle.                              |

If both are available Oracle picks API by default (cheaper to short-circuit). Override per-run with `--engine browser`.

## 2. Your first run

### API mode

```bash
export OPENAI_API_KEY=sk-...
oracle -p "Audit the storage layer for race conditions" \
  --file "src/storage/**/*.ts" \
  --file "!**/*.test.ts"
```

Oracle prints the assistant's reply on stdout and stores the run under `~/.oracle/sessions/<id>/`.

### Browser mode (no API key)

First run — log in once, browser stays open:

```bash
oracle --engine browser --browser-manual-login \
  --browser-keep-browser --browser-input-timeout 120000 \
  -p "HI"
```

Subsequent runs reuse the saved profile:

```bash
oracle --engine browser --browser-manual-login \
  --browser-auto-reattach-delay 5s \
  --browser-auto-reattach-interval 3s \
  --browser-auto-reattach-timeout 60s \
  -p "Audit the storage layer for race conditions" \
  --file "src/storage/**/*.ts"
```

`--browser-manual-login` skips Keychain cookie copy (no permission popups) and reuses a persistent automation profile under `~/.oracle/browser-profile`. This is the recommended browser authentication path. Live Chrome cookie copying is disabled by default; existing setups that intentionally depend on it can add `--browser-cookie-sync` or set `browser.cookieSync=true`.

### Render and copy

```bash
oracle --render --copy -p "Architecture review" --file "src/**/*.ts"
```

The bundle is on your clipboard. Paste it into ChatGPT, Claude, Gemini, AI Studio, or wherever you want the answer.
Generated text context includes stable `Lines:` ranges and `N |` prefixes for `path:line` citations. Direct browser file uploads and ZIP bundles keep the original file contents.

## 3. Preview before you spend

```bash
oracle --dry-run summary --files-report \
  -p "Audit the storage layer for race conditions" \
  --file "src/**/*.ts"
```

In API mode, `--dry-run summary` lists per-file token counts and estimates the request size, including overhead and the search allowance. Browser previews describe the composer and planned uploads. Use `--dry-run full` to read the assembled prompt.

For scripts, `--dry-run json` writes one JSON object to stdout. Diagnostics go to stderr. The output can contain the prompt and file contents, so treat it like the original files.

```bash
oracle --engine api --dry-run json -p "Review this package" --file package.json |
  jq '{model, tokenEstimate, files}'
```

## 4. Multi-model cross-check

Check keys/routes first:

```bash
oracle doctor --providers --models gpt-6.2-astra,gemini-4-carbon,claude-opus-5-5,grok-4.1
```

```bash
oracle -p "Cross-check the data layer assumptions" \
  --models gpt-6.2-astra,gemini-4-carbon,claude-opus-5-5,grok-4.1 \
  --allow-partial --write-output /tmp/oracle-panel.md \
  --file "src/**/*.ts"
```

One command, three providers. Oracle aggregates cost and token usage per model, writes per-model output files, and can keep successful answers when one provider fails auth or quota. See [Multi-model](multimodel.md) for output formats and [Mythical Pro Agents](mythical-pro-agents.md) for picking the right combo.

Need startup proof for a slow CLI path?

```bash
oracle --perf-trace --perf-trace-path /tmp/oracle-perf.json --dry-run summary -p "Quick smoke"
```

## 5. Reattach to a long run

Long GPT-6 Pro, Deep Research, and API runs can take several minutes. API runs detach by default; reattach later:

```bash
oracle status --hours 24
oracle session <id> --render
```

For browser runs, `--browser-auto-reattach-*` polls the existing ChatGPT tab when the page redirects mid-load. See [Sessions](sessions.md) for the full lifecycle.

## 6. Wire it into your coding agent

Drop this in `AGENTS.md` or `CLAUDE.md`:

```
- Oracle bundles a prompt plus the right files so a frontier model (GPT-6.2 Astra, Gemini 4, Claude Opus 5.5, Grok 4.1) can answer. Use when stuck, debugging, or reviewing.
- Run `oracle --help --verbose` once per session before first use.
```

Or wire MCP — see [MCP](mcp.md) and [Agents](agents.md).

## Where to go next

- [Mythical Pro Agents](mythical-pro-agents.md) — model lineup, costs, when to use which.
- [Browser Mode](browser-mode.md) — full reference for `--engine browser`.
- [Configuration](configuration.md) — defaults in `~/.oracle/config.json`.
- [Followups](followup.md) — continue an existing run with new files.
