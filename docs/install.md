---
title: Install
description: "Install Oracle via Homebrew, npm, or run on demand with npx. Node 24+ required."
---

## Homebrew (macOS / Linux)

```bash
brew install steipete/tap/oracle
```

The tap also publishes the `oracle-notifier` macOS helper used by long-running browser runs.

## npm / pnpm

```bash
npm install -g @steipete/oracle
# or
pnpm add -g @steipete/oracle
```

These commands install upstream Oracle. This fork is not published to npm and adds Claude/Grok browser adapters, account-pool routing, and Gemini Veo video generation; to use those features, build this checkout with `pnpm install`, `pnpm build`, and `npm install -g .`.

Requires Node **24 or newer**. After install:

```bash
oracle --help
oracle --version
```

## Run without installing

```bash
npx -y @steipete/oracle --help
pnpx @steipete/oracle --help
```

For this fork's locally installed CLI, use `oracle --help --verbose` instead.

`npx` is fine for CI, ad-hoc scripts, or when you don't want a global binary on the box. Cache the package in CI by pinning the version (`@steipete/oracle@0.12.1`) so you don't re-download on every job.

## API keys (optional)

API mode is opt-in and reads keys from the environment. Set whichever providers you'll use:

| Provider     | Env var                                                           | Models                                               |
| ------------ | ----------------------------------------------------------------- | ---------------------------------------------------- |
| OpenAI       | `OPENAI_API_KEY`                                                  | GPT-6.2 Astra, GPT-6.1, GPT-6, legacy GPT-5.x, Codex |
| Azure OpenAI | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT`, `..._DEPLOYMENT` | Supported OpenAI models hosted on Azure              |
| Google       | `GEMINI_API_KEY`                                                  | Gemini 4 Carbon, Gemini 3.1 Pro, Gemini 3.5 Flash    |
| Anthropic    | `ANTHROPIC_API_KEY`                                               | Claude Opus, Sonnet, Haiku 5.5                       |
| xAI          | `XAI_API_KEY`                                                     | Grok 4.1                                             |
| OpenRouter   | `OPENROUTER_API_KEY`                                              | Any OpenRouter id (e.g. `minimax/minimax-m2`)        |

If no API key is set, Oracle defaults to **browser mode** and routes the model to the matching signed-in ChatGPT, Gemini, Claude, or Grok website. See [Browser Mode](browser-mode.md) for the manual-login and account-pool flows.

## Where Oracle stores state

| Path                       | Contents                                                 |
| -------------------------- | -------------------------------------------------------- |
| `~/.oracle/config.json`    | Defaults (JSON5). See [Configuration](configuration.md). |
| `~/.oracle/sessions/<id>/` | Run logs, bundles, transcripts, generated artifacts      |
| `~/.oracle/cookies.json`   | (Optional) inline ChatGPT cookies for browser mode       |

Override the root with `ORACLE_HOME_DIR=/some/path` if you'd rather keep state under XDG config or per-project.

## Updating

```bash
brew upgrade oracle      # Homebrew
npm update -g @steipete/oracle
```

`oracle --version` reports the current build. Releases land on [GitHub Releases](https://github.com/steipete/oracle/releases) with notes copied from the [changelog](https://github.com/steipete/oracle/blob/main/CHANGELOG.md).
