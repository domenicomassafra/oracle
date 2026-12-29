# Gemini Integration

Oracle supports Gemini in two distinct ways:

1. **Gemini API mode** (`--engine api`) via `GEMINI_API_KEY`
2. **Gemini web (cookie) mode** (`--engine browser`) via your signed-in Chrome cookies at `gemini.google.com` (no API key required)

## Usage (API)

Oracle keeps using the Gemini Developer API `v1beta` endpoint for preview models and stable IDs. Vertex AI requests use `v1beta1`.

The `gemini` API alias now selects **Gemini 4 Carbon**. Explicit stable targets include `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.6-flash`, and `gemini-3.5-flash-lite`. See [models](models.md) for pricing and limits. New API IDs are rejected in web mode until their web routing is verified; use `--engine api`.

1. **Get an API Key:** Obtain a key from [Google AI Studio](https://aistudio.google.com/).
2. **Set Environment Variable:** Export the key as `GEMINI_API_KEY`.
   ```bash
   export GEMINI_API_KEY="your-google-api-key"
   ```
3. **Run Oracle:** Use the `--model` (or `-m`) flag to select Gemini.
   ```bash
   oracle --engine api --model gemini --prompt "Explain quantum entanglement"
   ```
   Use an explicit current model ID:
   ```bash
   oracle --engine api --model gemini-4-neon --prompt "..."
   ```
   Gemini 3.1 Pro is also available; Oracle dispatches it to Google's preview model id:
   ```bash
   oracle --engine api --model gemini-3.1-pro --prompt "..."
   ```
   For the lowest-cost current model:
   ```bash
   oracle --engine api --model gemini-3.5-flash-lite --prompt "..."
   ```

## Usage (Gemini web / cookies)

Gemini web mode is a cookie-based client for `gemini.google.com`. It does **not** use `GEMINI_API_KEY` and does **not** drive ChatGPT.

Prereqs:

- Chrome installed.
- Signed into `gemini.google.com` in the Chrome profile Oracle uses (default: `Default` profile).

Examples:

```bash
# Text run
oracle --engine browser --model gemini-3.5-flash --prompt "Say OK."

# Deep Think browser run (manual-login profile recommended on macOS)
oracle --engine browser --browser-manual-login \
  --model gemini-3-deep-think \
  --prompt "Think carefully, then answer in one paragraph."

# Generate an image (writes an output file)
oracle --engine browser --model gemini-3.1-pro \
  --prompt "a cute robot holding a banana" \
  --generate-image out.jpg --aspect 1:1

# Edit an image (input via --edit-image, output via --output)
oracle --engine browser --model gemini-3.1-pro \
  --prompt "add sunglasses" \
  --edit-image in.png --output out.jpg

# Generate a video with Veo (asynchronous; usually 1–3 minutes, 10 s 720p mp4 with audio)
oracle --engine browser --model gemini-3.1-pro \
  --prompt "a carpenter taps a chisel into an oak board" \
  --generate-video out.mp4 [--file first-frame.png]
```

Notes:

- Current explicit IDs are `gemini-3.1-flash-lite`, `gemini-3.5-flash`, and `gemini-3.1-pro`.
- Legacy `gemini-3-pro`, `gemini-2.5-pro`, and `gemini-2.5-flash` browser names remain accepted and map to current Gemini web models.
- If your logged-in Gemini account can’t access the requested model, Oracle auto-falls back to Gemini 3.1 Flash-Lite and logs the fallback in verbose mode.
- Pass `--no-gemini-fallback` to fail instead when the requested web model is unavailable or is not a known Gemini web model (without it, an unknown name maps to the default Pro model).
- Gemini web requests accept response headers up to 64 KiB automatically, including Google's large security and reporting policies; no Node options are required. These requests honor `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` (including lowercase equivalents) and Node's TLS trust configuration.
- This path runs fully in Node/TypeScript (no Python/venv dependency).
- Local MCP consultations and detached workers use the same Gemini executor as the CLI and preserve the session's saved Gemini options. The explicit model key takes precedence over ChatGPT picker labels.
- Gemini browser runs also support `--remote-host`. Upgrade both endpoints, sign into Gemini on the service host, then run `oracle --engine browser --model gemini-3.5-flash --remote-host <host:port> --remote-token <token> --prompt "Say OK."`. New runs and restarts dispatch the Gemini web executor on that host; Google cookies and browser state stay there. Host manual-login profiles and `oracle serve --browser-attach-running` are supported. Text, file attachments, YouTube prompts, thoughts, and `--no-gemini-fallback` are forwarded; image/video generation and image editing still require a local Gemini run.
- `--generate-video` sends the web UI's "Create video" tool, then polls the chat until Gemini attaches the mp4 (up to 10 minutes). When the turn ends without a video (daily limit, plan upsell or refusal) the run fails with Gemini's reply text; nothing is saved. Each run uses one video from the account's daily allowance.
- When `accountPool` is configured, `--generate-video` selects an account with the `video` capability. Use `--account <id>` or `--profile <name>` to choose an isolated Gemini profile explicitly.
- `--browser-model-strategy` only affects ChatGPT automation; Gemini web always uses the explicit Gemini model ID.
- `gemini-3-deep-think` and `gemini-3-pro-deep-think` select the same browser-only model in the CLI and MCP. Preview it with `oracle --engine browser --model gemini-3-deep-think --dry-run summary -p "Review this"`. API and multi-model requests reject Deep Think.
- Oracle intentionally does not expose generic `low` / `medium` / `high` Gemini aliases. Explicit IDs keep model choice, billing, and thinking-effort configuration distinct.
- If Chrome cookie extraction fails, the missing-cookie error now includes any cookie-reader warnings plus `--browser-manual-login` / `--browser-inline-cookies-file` guidance.

## Implementation details

### Gemini API adapter

- `src/oracle/gemini.ts` — adapter using `@google/genai` that returns a `ClientLike`.
  - Model IDs: `gemini-3.1-flash-lite` and `gemini-3.5-flash` use their stable API IDs; `gemini-3.1-pro` maps to `gemini-3.1-pro-preview`; legacy `gemini-3-pro` maps to `gemini-3.1-pro-preview` because its original preview retired.
  - Request mapping: `OracleRequestBody` → Gemini request; `web_search_preview` maps to Gemini search tooling.
  - Response mapping: Gemini responses → `OracleResponse`.
  - Streaming: wraps Gemini’s async iterator as `ResponseStreamLike`.
- `src/oracle/run.ts` — selects `GEMINI_API_KEY` vs `OPENAI_API_KEY` based on model prefix.
- `src/oracle/config.ts` / `src/oracle/types.ts` — model config + `ModelName`.

### Gemini web client (cookie-based)

- `src/gemini-web/models.ts` — centralizes current private web model headers, legacy aliases, and fallback selection.
- `src/gemini-web/client.ts` — talks to `gemini.google.com` and downloads generated images via authenticated `gg-dl` redirects.
- `src/gemini-web/http.ts` — uses a reusable, Gemini-only Undici dispatcher with a 64 KiB response-header limit. It does not change the global dispatcher or replay failed requests. Embedders with custom dispatcher/proxy/TLS settings can use `createGeminiWebDispatcher(options)` and pass `dispatcher` to `fetchGeminiWebResource`; an explicitly supplied dispatcher owns its header limit. Global dispatcher customizations do not configure this dedicated transport.
- `src/gemini-web/executor.ts` — browser-engine executor for Gemini (loads Chrome cookies and runs the web client).

## Testing

- Unit/regression: `pnpm vitest run tests/gemini.test.ts tests/gemini-web`
- Live (API): `ORACLE_LIVE_TEST=1 pnpm vitest run tests/live/gemini-live.test.ts`
- Live (Gemini web/cookies): `ORACLE_LIVE_TEST=1 pnpm vitest run tests/live/gemini-web-live.test.ts`

## Opt-in thinking DOM transport

The local browser executor supports `--gemini-browser-mode auto|http|dom`. Omitting it (or `auto`) preserves the existing routing: ordinary Gemini models use HTTP, while text-only Deep Think uses DOM. `http` explicitly selects the cookie client. HTTP errors never trigger DOM fallback.

For experimental, text-only Extended Thinking UI automation, use:

```bash
oracle --engine browser --model gemini-3.1-pro --gemini-browser-mode dom -p "Review this design"
```

Gemini 4 web tiers (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`) always use DOM mode, in `auto` too: Oracle opens the mode picker, selects the tier by name and the Thinking level (Low/Medium/High, Italian labels accepted; `--browser-thinking-time` light→Low, standard→Medium, extended/heavy→High, default High), then reopens the picker and requires the button to name the tier and both options to read `aria-checked="true"` before typing. Upsell or disabled tiers (Carbon on Google AI Pro), a missing level, or failed read-back abort the run; `--gemini-browser-mode http`, attachments, and image/video generation are rejected. After the answer Oracle re-reads the picker and records a warning if the tier changed.

Connected Gemini apps: `--gemini-app "Computer MCP"` (repeatable) mentions an app the way a user does: Oracle types `@Computer`, clicks the menu entry whose text is exactly `Computer MCP`, checks the chip in the editor, then types the prompt. If the menu does not offer exactly that name, the run stops before sending. Tool calls ask for consent in the answer ("Consenti a Gemini di usare …?"): with `--gemini-app-consent never` (default) the run stops with "tool consent required"; with `once` Oracle clicks only "Consenti una volta" / "Allow once" for each request, never "Always allow", and records the number of approvals in session metadata (`browser.geminiApps`). Gemini decides whether to ask: in real runs it has executed tool calls without any consent prompt, and then neither mode stops them (`never` only stops the run when a prompt appears; the approval count stays 0). `--gemini-app-consent` is not a sandbox: restrict what the connected app can do on the MCP server side. Apps need the DOM transport (`gemini-4-*` or `--gemini-browser-mode dom`) and local Chrome.

Explicit DOM mode supports only `gemini-3.1-pro` (including its legacy Pro aliases) and `gemini-3-deep-think`. It requires a uniquely matching, visible, enabled mode control and a matching active mode before sending the prompt. Titles, accessible labels, test IDs, and the descriptions “Complex Problem Solving” and “Max Parallel Reasoning” are recognized. Missing, ambiguous, or wrong-mode evidence aborts; Oracle does not switch to HTTP. This observes UI mode labels, not backend model identity.

DOM mode rejects file attachments, image generation/editing, and `--remote-host`; use an explicit HTTP run for those operations. Text inlined into the prompt is supported. The transport choice is saved with sessions and reused by restart. The new Extended Thinking route is qualified against synthetic fixtures only; signed-in Gemini layouts and account eligibility have not been live-qualified. Keep using HTTP unless you deliberately opt into this experimental route.
