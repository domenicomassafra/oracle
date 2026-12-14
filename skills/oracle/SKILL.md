---
name: oracle
description: "Oracle second-model review: bundle prompts/files, debug, refactor, design."
---

# Oracle (CLI) — best use

Oracle bundles a prompt and selected files into a one-shot request so another
model can answer with real repository context through the API or browser. A
prompt is required; attach files only when they add necessary context. Treat
responses as advisory and verify them against the codebase and tests.

When an operator exposes a shared subscription-backed browser through MCP,
respect its engine policy. `ORACLE_MCP_ENGINE_POLICY=browser-only` means API
engine requests and multi-model fan-out are intentionally unavailable; do not
work around that boundary or retry through a paid provider route.

## Main use case (browser, GPT-6)

Use browser mode with GPT-6 when the authorized ChatGPT account exposes it.
Oracle already supports the GPT-6 picker, the `latest` alias, and verified
effort selection. Select the model and effort explicitly; never mistake a
generic Pro pill for proof of which model served the answer.

Recommended defaults:

- ChatGPT browser default (no `--model`): GPT-6.2 at High effort; add `--browser-model-strategy strict` to refuse unless the page shows `GPT-6.2` and `High`

- Engine: browser (`--engine browser`)
- GPT-6 browser: `--model gpt-6 --browser-thinking-time extra-high`
- GPT-6 browser Pro: `--model gpt-6-pro` (fails closed if Pro cannot be verified)
- GPT-6 API, only if separately authorized and cost-approved:
  `--model gpt-6.2-astra --reasoning-mode pro`
- Legacy fallback: use GPT-5.6 or GPT-5.5 **only if explicitly requested or
  approved**. Never silently downgrade a GPT-6 request.
- Attachments: directories/globs plus excludes; never attach secrets by default

Model availability and Pro effort are account-dependent. Confirm the selected
GPT-6 radio and effort before submitting; if unavailable, report the blocked
request rather than silently switching to another model.

## GPT-6 model selection

Supported explicit targets:

- Browser `gpt-6`, `gpt-6-astra`, or `latest`: select the GPT-6 entry.
- Browser `gpt-6-pro`: select GPT-6 with Pro effort.
- API `gpt-6.2-astra`: select the current GPT-6.2 API model; request Pro reasoning
  explicitly when approved. `gpt-6-pro` is not an API model slug.
- GPT-5.6 aliases remain compatible for **explicit legacy requests**, not as
  the default recommendation.

For a browser consultation, use:

```bash
oracle --engine browser --browser-manual-login --model gpt-6 \
  --browser-thinking-time extra-high \
  -p "<task>" --file "src/**"
```

For a GPT-6 browser Pro consultation, use:

```bash
oracle --engine browser --browser-manual-login --model gpt-6-pro \
  -p "<task>" --file "src/**"
```

GPT-6 and Pro are independently verified in the browser. An observed picker
selection does not prove backend execution identity; retain run receipts.

## Local fork CLI

Use the `oracle` executable installed from the owner fork
(`domenicomassafra/oracle`, pinned by revision in the dotfiles installer). The
fork-only browser providers and account-pool routing are not in the upstream
npm package. Verify the installed version and model picker before a live
request:

```bash
oracle --version
oracle --help --verbose
oracle --dry-run summary -p "<task>" --file "src/**"
```

The API default is GPT-6.2 Astra (`gpt-6.2-astra`); the browser Pro target is
`gpt-6-pro`. Never treat an older GPT-5.x fallback as GPT-6.

## Delegated runs (web chat as a worker)

When a ChatGPT or Gemini web chat does work for you (for example through the
owner's Computer MCP connector), model and effort must be proven, not assumed:

- ChatGPT: pass `--browser-model-strategy strict` with an explicit
  `--model` and `--browser-thinking-time`; Oracle refuses to submit if the
  picker cannot confirm both. Check `oracle status <id>` for the evidence.
- Gemini web: use `--model gemini-4-neon` (best tier on Google AI Pro;
  `gemini-4-carbon` is an Ultra upsell and is refused) with
  `--no-gemini-fallback`. Gemini 4 runs use the page's mode picker, default
  to the High thinking level and record tier and level as verified only when
  read back from the page. They are text-only: images and Veo still go
  through `gemini-3.1-pro` over HTTP, whose served model is unverified.
- Gemini apps: `--gemini-app "Computer MCP"` attaches the connected app as
  the user's @-mention does. `--gemini-app-consent once` clicks only "Allow
  once"; `never` (default) stops when Gemini asks. Gemini can call tools
  without asking, so neither mode is a permission boundary: limit access on
  the MCP server side.
- Claude web: `--model claude-opus-5.5` with `--browser-model-strategy
  strict` and `--browser-thinking-time` (light/standard/extended/heavy/max =
  Basso/Medio/Alto/Extra/Max); Fable needs paid credits and is refused.
- Grok web: only the free "Veloce" mode is selectable (others need
  SuperGrok); the model version is not shown and stays `verified: false`.
- The chat's tool calls are claims until checked: ask for a value only the
  tool can know (file hash, nonce) and compare it with your own command and
  the tool server's local call log.
- Oracle stays a transport. Do not build a second orchestrator around it.

## Image-generation requests

Oracle generates images with both ChatGPT (GPT Image) and Gemini (Nano Banana
family) through their browser sessions; it is not a third image model. Google
Flow (`gflow`) is a separate tool that covers Gemini/Nano Banana only, never
ChatGPT. Pick Flow when you need 9:16, several outputs in one run or the Flow
quota; pick Oracle for GPT Image, for edits of an exact file, or when Flow is
unavailable. Under the owner's B-9 decision, use
the browser route and an already-authorized subscription. Do not route image
generation through a metered API or silently select a paid API engine.

Upstream 0.26.0 already implements `--generate-image` and `--edit-image` for
ChatGPT and Gemini. The fork-specific media addition is Veo `--generate-video`,
which uses an account with the `video` capability when `accountPool` is set.

- **ChatGPT generation:** use `--engine browser --generate-image <output>`
  with the authorized ChatGPT model/profile. ChatGPT browser runs save image
  download artifacts when present. For an edit, attach the exact source with
  `--file <source>` and request the edit while saving the generated result;
  `--edit-image` is Gemini-only.
- **Gemini generation:** use `--engine browser --model gemini-3.1-pro
  --generate-image <output>`. For an edit, pass the exact source with
  `--edit-image <source> --output <output>`.
- **Saved file:** Gemini serves JPEG even for a `.png` request. Since 0.24.1
  Oracle renames the file to its real format (`a.png` becomes `a.jpg`) and
  prints the final path after "Saved to:"; use that path. Observed 6 Dec 2026:
  Gemini 16:9 gives 1376x768 in about 30 s, ChatGPT (GPT-6) gives 1672x941 PNG
  in about 2 min.
- **Gemini aspect ratios:** `--aspect` supports `1:1`, `3:4`, `4:3` and
  `16:9`. ChatGPT browser generation uses the controls available in its UI;
  do not claim an exact ratio unless the saved file confirms it.
- **MCP:** use `chatgpt_image` when the caller exposes that tool and its
  attachment/output contract fits the request. Do not create a second browser
  automation script for the same ChatGPT or Gemini route.
- **Remote mode (`--remote-host minipc:9473`, from the Studio or a laptop):**
  - ChatGPT images work since 0.23; proved on 6 Dec 2026 with 0.26.1 on both
    ends. The client checks the host's health first and refuses to send if the
    host does not advertise `generatedImages:true`; then Oracle on the
    MiniPC drives the shared Chrome (`17629`), captures the image and the client
    downloads it to the local `--generate-image` path. Use the token as in
    `~/ControlCenter/config/oracle/README.md` (`secret env ORACLE_SERVE_TOKEN`).
  - Gemini images and video are refused locally in about a second ("Remote
    Gemini image/video generation ... not supported"), before anything is
    sent. Run those on the MiniPC itself: `ssh minipc oracle --engine browser
    --browser-attach-running --remote-chrome 127.0.0.1:17629 --model
    gemini-3.1-pro --generate-image <file> ...`, then `scp` the file back.
  - If a remote image fails, read the message and these docs before touching
    the service: a version mismatch (host older than 0.23) or a Gemini request
    explains it. Do not restart `oracle-serve.service` to diagnose, and say so in
    the report if a restart was needed.
- **When is the image ready?** A run is done when the process exits 0, the
  output file exists with a non-zero size and its magic bytes match an image
  (`file <path>`). Local runs also print `Saved to: <path>`; the remote client
  prints only "Generated 1 image(s)", so judge by the file. Times observed:
  Gemini about 30 s, ChatGPT 1 to 2 min.
- **Run long jobs in the background:** start with the output redirected to a
  log (`> run.log 2>&1`) and wait on a condition (exit status, file present),
  never a fixed `sleep`; a foreground command killed by a timeout can leave the
  Chrome profile locked. If a run times out reattach (`oracle session <id>`),
  do not re-run.
- **Account and cleanup:** every image run writes one chat in the owner's
  ChatGPT or Gemini account. Before the first run write the host, the Chrome
  profile, the account and that count; after the file is delivered and verified,
  delete those chats with the site's Delete button in your own browser tab, never
  with guessed endpoints or a session token taken from the page. Router first:
  for images open the `media` router and `image-production` before this skill.
- **Image-only ChatGPT replies:** Oracle 0.23.0+ recognizes assistant image
  turns that expose only `data-conversation-role`; the 0.26.x builds
  retains this behavior so `--generate-image` can save these replies.
- **Video:** `--generate-video out.mp4` generates a Veo clip through Gemini
  web (Gemini browser mode, local run only, not `--remote-host`): about 10 s,
  1280x720, with audio, in 1–3 minutes. Add `--file first-frame.png` for
  image-to-video. Each run spends one video of the account's daily allowance;
  when `accountPool` is configured, the run requires the `video` capability;
  when it is used up Oracle fails with Gemini's "limit resets" reply instead of
  saving a file. Check the mp4 with `ffprobe` (duration, resolution, audio).
  `--youtube` only analyzes an existing YouTube video.

The image-generation capability, not the text reasoning model's version,
determines the route. Verify the saved image's dimensions, format and actual
visual content before reporting success. A preview, a text-only answer or a
queued browser run is not an image artifact.

## Golden path

1. Pick the smallest file set that still contains the truth.
2. Preview the bundle with `--dry-run` and `--files-report`.
3. Use browser mode for GPT-6; use API only when explicitly intended.
4. If a run detaches or times out, reattach to the stored session instead of
   starting a duplicate.

## Commands

- Show help:
  - `oracle --help --verbose`

- Preview without calling a model:
  - `oracle --dry-run summary -p "<task>" --file "src/**" --file "!**/*.test.*"`
  - `oracle --dry-run full -p "<task>" --file "src/**"`

- Inspect token usage:
  - `oracle --dry-run summary --files-report -p "<task>" --file "src/**"`

- Browser run:
  - `oracle --engine browser --browser-manual-login --model gpt-6 --browser-thinking-time extra-high -p "<task>" --file "src/**"`

- Manual paste fallback:
  - `oracle --render-markdown --copy-markdown -p "<task>" --file "src/**"`
  - `--render` is an alias for `--render-markdown`.

- Performance trace:
  - `oracle --perf-trace --perf-trace-path /tmp/oracle-perf.json --dry-run summary -p "<task>" --file "src/**"`

## Attaching files

`--file` accepts files, directories, and globs. Pass it multiple times or use
comma-separated entries.

- Include: `--file "src/**"`, `--file src/index.ts`, `--file docs --file README.md`
- Exclude: prefix a pattern with `!`, for example `--file "!src/**/*.test.ts"`
- Default ignored directories: `node_modules`, `dist`, `coverage`, `.git`,
  `.turbo`, `.next`, `build`, and `tmp`
- Globs honor `.gitignore` and do not follow symlinks.
- Dotfiles require an explicit dot-segment in the pattern, such as
  `--file ".github/**"`.
- Files over 1 MB are rejected by default; configure
  `ORACLE_MAX_FILE_SIZE_BYTES` or `maxFileSizeBytes` when necessary.

Keep total input under roughly 196k tokens. Use `--files-report` or
`--dry-run json` to identify oversized inputs. Never attach `.env` files,
private keys, auth tokens, or other secrets unless they have been redacted and
are essential to the question.

## Engines and browser controls

- Auto-selection uses API when `OPENAI_API_KEY` is set and browser otherwise.
- Browser routes GPT to ChatGPT, Gemini to Gemini web, Claude 5.5 to `claude.ai`,
  and Grok 4.1 to `grok.com`. Claude model selection is verified in its picker;
  Grok's Veloce selection is best-effort and recorded as unverified.
- Current model families include GPT-6.2, legacy GPT-5.x, Gemini 4 / 3.1,
  Claude 5.5, and Grok 4.1; availability depends on engine and provider.
- Claude and Grok browser adapters require signed-in Chrome profiles and accept
  prompt text only; use API mode for direct file uploads. `--models` fan-out
  uses API mode.
- API runs require explicit user consent because they may incur usage costs.
- Browser attachments use `--browser-attachments auto|never|always`.
- Browser uploads keep one text/source file native and bundle multiple
  text/source files. `auto` keeps flattened text for text-only uploads; use
  `--browser-bundle-format zip` for a filesystem tree, or `--browser-bundle-files`
  to force every resolved attachment into one bundle.
- Reuse an existing Chrome session with `--browser-tab <ref>`,
  `--browser-attach-running`, or `--remote-chrome <host:port>`.
- Add `--browser-no-focus` (config `browser.noFocus`) to keep Chrome in the
  background during launch, new tabs, and send. When
  focus emulation is available, an ordinary run does not steal keyboard focus
  or switch macOS Spaces; if it cannot be enabled, Oracle tries to bring
  Chrome forward before clicking. A reattach that falls back to relaunching
  Chrome can still activate it.
- Use `--browser-model-strategy select|strict|current|ignore` to control picker
  behavior.
- Configure isolated browser accounts in `~/.oracle/config.json` under
  `accountPool`. Select an account with `--account <id>` or its friendly name
  with `--profile <name>`; the flags are mutually exclusive. Each account needs
  a unique `profileDir` and declares `providers` plus `capabilities`.
- Account capabilities are `text`, `image`, and `video`. Oracle chooses text for
  ordinary prompts, image for `--generate-image` / `--edit-image`, and video for
  `--generate-video`. Project configs cannot define `accountPool`; receipts and
  selection errors omit account IDs and profile paths.
- Use `--browser-follow-up "<prompt>"` for another turn in the same browser
  conversation, or `--followup <sessionId|responseId>` for a stored run.
- Use `--browser-research deep` only when Deep Research is explicitly wanted.

## API preflight

Before an API run, check provider readiness without printing secrets:

```bash
oracle doctor --providers --models gpt-6.2-astra,claude-opus-5-5,gemini-4-carbon,grok-4.1
oracle --preflight --models gpt-6.2-astra,gemini-4-carbon
oracle --route --model gpt-6.2-astra
```

Use `--provider openai` or `--no-azure` when first-party OpenAI routing is
required. For multi-model panels where partial success is useful, use
`--allow-partial --write-output <path>` so successful outputs and the manifest
can be recovered.

Set an explicit deadline for automation, for example `--timeout 10m`; Oracle
derives the HTTP timeout unless `--http-timeout` is supplied.

## Sessions and recovery

- Sessions are stored under `~/.oracle/sessions`; override with
  `ORACLE_HOME_DIR`.
- Browser artifacts include `transcript.md` and, when available, research
  reports and generated images.
- List recent sessions with `oracle status --hours 72`.
- Attach with `oracle session <id> --render`.
- Use `--slug "<3-5 words>"` for readable session IDs.
- If a run times out, reattach; do not re-run it. Use `--force` only when a
  genuinely new identical run is intended.
- Successful non-project browser one-shots are archived automatically by
  default; override with `--browser-archive never|always`.

## Prompt template

Oracle starts with zero project knowledge. Include:

- Project briefing: stack, services, build/test commands, and platform constraints
- Where things live: entrypoints, configs, key modules, and dependency boundaries
- Exact question, prior attempts, and verbatim error text
- Constraints such as API compatibility, performance budgets, and files not to change
- Desired output such as a patch plan, tests, risk list, or tradeoff comparison

For a long investigation, make the prompt restorable: put a 6–30 sentence
briefing at the top, concrete reproduction and errors in the middle, and attach
all context files required by a fresh model at the bottom. Oracle runs are
one-shot; the model does not remember prior runs.
