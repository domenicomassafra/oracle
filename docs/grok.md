# Grok 4.1 (xAI)

Oracle supports Grok through the xAI Responses API and an experimental browser adapter.

## API mode

- Model key: `grok-4.1` (mapped to API id `grok-4-1-fast-reasoning`). Alias: `grok`.
- Endpoint: defaults to `https://api.x.ai/v1` or `XAI_BASE_URL`.
- Auth: `XAI_API_KEY`.
- Background runs are not supported; Oracle forces foreground streaming.
- Search uses xAI's `web_search` tool rather than OpenAI's `web_search_preview`.
- Pass `--base-url` to override the endpoint.

## Grok web mode

```bash
oracle --engine browser --model grok-4.1 \
  -p "Summarize the latest public changes in this project"
```

The browser adapter uses the signed-in `grok.com` session and currently selects the Veloce/Fast mode best-effort. The website does not expose a stable selected-model identity, so Oracle records model selection as **unverified**. Use API mode when exact model identity or direct file uploads are required. The adapter requires an existing signed-in Chrome profile and accepts prompt text only. Select an isolated account with `--account <id>` or `--profile <name>` when `accountPool` is configured.
