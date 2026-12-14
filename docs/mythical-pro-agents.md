---
title: Mythical Pro Agents
description: "The frontier model lineup Oracle speaks to — GPT-6.2 Astra, Gemini 4, Claude 5.5, Grok 4.1, and Deep Research — and when to reach for each."
---

The headline frontier models — the ones marked **Pro** — are slow, expensive, and gated behind separate consumer subscriptions or per-token bills. Oracle is the single CLI that talks to all of them with the same flags, the same session store, and the same bundling rules.

## The lineup

See the [current catalog](models.md) for verified IDs, prices, limits, and retirements.

| Model                     | Engine              | ID                                       | Role                           |
| ------------------------- | ------------------- | ---------------------------------------- | ------------------------------ |
| GPT-6.3 Astra             | API or ChatGPT Work | `gpt-6.3-astra` (default)                | Demanding review and reasoning |
| GPT-6.2 Sol               | API or ChatGPT Work | `gpt-6.2-sol`                            | Everyday work at lower cost    |
| Gemini 4 Carbon           | API                 | `gemini-4-carbon`                        | Complex reasoning              |
| Gemini 4 Neon / Hydrogen  | API                 | `gemini-4-neon` / `gemini-4-hydrogen`    | Faster Gemini work             |
| Gemini 3.1 Pro            | API or browser      | `gemini-3.1-pro`                         | Existing Gemini web features   |
| Claude Fable 5.2          | API or Claude web   | `claude-fable-5-2`                       | Demanding reasoning            |
| Claude Opus 5.5           | API or Claude web   | `claude-opus-5-5`                        | General Claude default         |
| Claude Sonnet / Haiku 5.5 | API or Claude web   | `claude-sonnet-5-5` / `claude-haiku-5-5` | Faster Claude work             |
| Grok 4.1                  | API or Grok web     | `grok-4.1`                               | xAI reasoning and web search   |

Plus any **OpenRouter** id — e.g. `minimax/minimax-m2`, `openai/gpt-4o-mini`, `qwen/qwen-2.5-coder-32b-instruct` — when you set `OPENROUTER_API_KEY`.

## When to reach for which

### GPT-6.3 Astra (default)

Choose Astra for demanding architecture reviews and complex bugs. API reasoning effort defaults to medium; increase it with `--reasoning-effort max`. For Pro, use `--model gpt-6.2-astra --reasoning-mode pro` in API mode. Browser availability depends on the active Chat/Work surface.

```bash
oracle --engine browser --model gpt-6.3-astra \
  -p "Plan the auth migration end-to-end" \
  --file "src/auth/**" --file "docs/auth.md"
```

### Gemini 3.1 Pro

Free in browser mode if you're signed into `gemini.google.com` in Chrome. Also the path for **YouTube transcript analysis** (`--youtube`) and **image generation/edit** (`--generate-image`, `--edit-image`).

```bash
oracle --engine browser --model gemini-3.1-pro \
  --prompt "a minimalist eye-of-providence logo, vector" \
  --generate-image out.png --aspect 1:1
```

### Claude Opus 5.5

Use the Anthropic API for direct file uploads and predictable API usage, or the signed-in Claude web adapter when you want the website's search and research features. The browser adapter verifies the selected Claude 5.5 model before submitting.

```bash
oracle -p "Audit this state machine for unreachable transitions" \
  --model claude-opus-5-5 --file "src/state/**"
```

For a web-backed Claude conversation, add `--engine browser`; the same model ID selects the matching Claude 5.5 option in the website picker.

### Grok 4.1

Use `--engine api` with `XAI_API_KEY` for verified model routing and direct file context. The experimental Grok web adapter uses a signed-in `grok.com` session; its Veloce mode is best-effort and the session records model selection as unverified.

```bash
oracle --engine browser --model grok-4.1 \
  -p "Research the latest public changes in this repository"
```

### Multi-model triangulation

When the answer matters, ask three:

```bash
oracle -p "Will this migration corrupt user data under concurrent writes?" \
  --models gpt-6.3-astra,gemini-4-carbon,claude-opus-5-5 \
  --file "migrations/0042_user_schema.sql" \
  --file "src/db/**"
```

Oracle aggregates per-model cost in the run summary. See [Multi-model](multimodel.md).

## Deep Research (browser only)

Browser mode can flip ChatGPT into Deep Research mode for cited reports:

```bash
oracle --engine browser --model gpt-6.3-astra \
  --browser-research deep \
  -p "Survey approaches for embedded vector search in a Rust app, with citations"
```

The captured report lands at `~/.oracle/sessions/<id>/artifacts/deep-research-report.md`. Deep Research can run for an hour or more — Oracle stores the session and reattaches.

## Thinking time

Pro / Thinking models in browser mode accept a `--browser-thinking-time` knob:

| Level        | What it maps to in ChatGPT                          |
| ------------ | --------------------------------------------------- |
| `light`      | Instant / Quick                                     |
| `standard`   | Medium / Standard                                   |
| `extended`   | High / Pro Extended / Thinking Extended             |
| `extra-high` | Extra High on supported GPT-6 models                |
| `heavy`      | Matching Heavy row; otherwise keep the current tier |
| `max`        | Public Max tier; requires confirmed selection       |

```bash
oracle --engine browser --model gpt-6.3-astra \
  --browser-thinking-time extended \
  -p "Refactor this hot path" --file "src/render/**"
```

## Pricing notes (rough heuristics, not contracts)

- **GPT-6.2 Astra / Sol** (API): token prices vary by model and effort. Watch the run summary.
- **GPT-6 Pro** (browser): available through an eligible signed-in ChatGPT account.
- **Gemini 3.1 Pro** (browser): available through a signed-in Google account, subject to account access.
- **Claude 5.5**: per-token API or an eligible signed-in Claude web account.
- **Grok 4.1**: per-token API or a signed-in Grok web account; web model selection remains unverified.
- **OpenRouter ids**: pricing varies wildly per provider; always preview with `--dry-run summary`.

`--files-report` plus `--dry-run summary` is the right reflex before any Pro run on a large bundle. Token counts ≠ dollars, but they're a close-enough proxy.

## Engine compatibility

| Capability                 | API               | ChatGPT web | Gemini web | Claude web | Grok web |
| -------------------------- | ----------------- | ----------- | ---------- | ---------- | -------- |
| GPT-6 family               | ✅                | ✅          | —          | —          | —        |
| Gemini 3.1 Pro             | ✅                | —           | ✅         | —          | —        |
| Claude 5.5                 | ✅                | —           | —          | ✅         | —        |
| Grok 4.1                   | ✅                | —           | —          | —          | ⚠️       |
| OpenRouter ids             | ✅                | —           | —          | —          | —        |
| Multi-model in one run     | ✅                | —           | —          | —          | —        |
| Followup / lineage         | ✅ (OpenAI/Azure) | partial     | —          | —          | —        |
| Image generation           | —                 | ✅          | ✅         | —          | —        |
| Video generation (Veo)     | —                 | —           | ✅         | —          | —        |
| YouTube analysis           | —                 | —           | ✅         | —          | —        |
| Deep Research              | —                 | ✅          | —          | —          | —        |
| `--render --copy` fallback | ✅                | ✅          | ✅         | ✅         | ✅       |

`⚠️` means the web adapter can submit through the provider site, but its model-selection evidence is explicitly unverified.

See provider-specific docs for the gory details: [OpenAI / Azure / OpenRouter](openai-endpoints.md), [Gemini](gemini.md), [Anthropic](anthropic.md), [Grok](grok.md).
