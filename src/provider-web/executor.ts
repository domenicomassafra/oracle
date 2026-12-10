import os from "node:os";
import path from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { readDevToolsPort } from "../browser/profileState.js";
import type { BrowserRunOptions, BrowserRunResult } from "../browser/types.js";
import { estimateTokenCount } from "../browser/utils.js";
import { BrowserRunCancelledError } from "../oracle/errors.js";

type Provider = "claude" | "grok";

const CLAUDE_URL = "https://claude.ai/new";
const GROK_URL = "https://grok.com/?q=&reasoningMode=none&voice=false";

// Stable DOM attributes survive Italian/English browser-localized composer labels.
export const CLAUDE_COMPOSER_SELECTOR = '[contenteditable="true"][data-testid="chat-input"]';
export const GROK_COMPOSER_SELECTOR = '[contenteditable="true"][role="combobox"]';

export function resolveProviderWebTarget(model: string): {
  provider: Provider;
  url: string;
  label: string;
} {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith("claude")) {
    const label = normalized.endsWith("fable-5-2")
      ? "Fable 5.2"
      : normalized.endsWith("opus-5-5")
        ? "Opus 5.5"
        : normalized.endsWith("sonnet-5-5")
          ? "Sonnet 5.5"
          : normalized.endsWith("haiku-5-5")
            ? "Haiku 5.5"
            : undefined;
    if (!label) throw new Error(`Unsupported Claude web model: ${model}`);
    return {
      provider: "claude",
      url: CLAUDE_URL,
      label,
    };
  }
  if (normalized.startsWith("grok")) {
    return { provider: "grok", url: GROK_URL, label: "Veloce" };
  }
  throw new Error(`Unsupported provider web model: ${model}`);
}

export function assertProviderWebInputSupport(
  options: Pick<BrowserRunOptions, "attachments" | "fallbackSubmission">,
): void {
  if (
    (options.attachments?.length ?? 0) > 0 ||
    (options.fallbackSubmission?.attachments.length ?? 0) > 0
  ) {
    throw new Error(
      "Claude and Grok browser adapters do not upload file attachments; use inline text or --engine api.",
    );
  }
}

async function resolveBrowserUrl(config: BrowserRunOptions["config"]): Promise<string> {
  if (config?.remoteChrome) {
    return `http://${config.remoteChrome.host}:${config.remoteChrome.port}`;
  }
  if (config?.debugPort) {
    return `http://127.0.0.1:${config.debugPort}`;
  }
  const profileDir =
    config?.manualLoginProfileDir ??
    path.join(os.homedir(), ".local", "state", "oracle", "browser-profile");
  const port = await readDevToolsPort(profileDir);
  if (!port) {
    throw new Error(
      `No signed-in Oracle browser is running for ${profileDir}. Start the manual-login browser or pass --remote-chrome host:port.`,
    );
  }
  return `http://127.0.0.1:${port}`;
}

async function clickButtonByText(page: Page, text: string): Promise<boolean> {
  return page.evaluate((expected) => {
    const button = Array.from(document.querySelectorAll("button")).find(
      (candidate) => candidate.textContent?.trim() === expected,
    );
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  }, text);
}

async function closeGrokOverlays(page: Page): Promise<void> {
  // Cookie/consent dialogs hydrate asynchronously; retry dismissal so a late
  // banner cannot sit over the composer when typing starts.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const clicked = await page.evaluate(() => {
      const exactButton = (text: string) =>
        Array.from(document.querySelectorAll("button")).find(
          (candidate) => candidate.textContent?.trim() === text,
        );
      const rejectX =
        exactButton("Rifiuta") ??
        exactButton("Rifiuta tutto") ??
        exactButton("Reject") ??
        exactButton("Reject all");
      if (rejectX instanceof HTMLElement) rejectX.click();
      const privacyClose = Array.from(document.querySelectorAll("button")).find((candidate) =>
        /close privacy preference center|chiudi il centro preferenze/i.test(
          candidate.getAttribute("aria-label") ?? "",
        ),
      );
      if (privacyClose instanceof HTMLElement) privacyClose.click();
      return Boolean(rejectX) || Boolean(privacyClose);
    });
    if (!clicked) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function selectClaudeModel(page: Page, label: string): Promise<string> {
  const opened = await page.evaluate(() => {
    const button = Array.from(document.querySelectorAll("button")).find((candidate) =>
      /^(model|modello):/i.test(candidate.getAttribute("aria-label") ?? ""),
    );
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  });
  if (!opened) throw new Error("Claude model picker is not available in the signed-in session.");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const selected = await page.evaluate((expected) => {
    const option = Array.from(document.querySelectorAll('[role="menuitemradio"]')).find(
      (candidate) =>
        (candidate.textContent?.trim().replace(/^claude\s+/i, "") ?? "")
          .toLowerCase()
          .startsWith(expected.toLowerCase()),
    );
    if (!(option instanceof HTMLElement)) return false;
    option.click();
    return true;
  }, label);
  if (!selected) throw new Error(`Claude web model ${label} is not offered by this account.`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const active = await page.evaluate(
    () =>
      Array.from(document.querySelectorAll("button"))
        .map((candidate) => candidate.getAttribute("aria-label") ?? "")
        .find((value) => /^(model|modello):/i.test(value)) ?? "",
  );
  const activeLabel = active.replace(/^(model|modello):\s*/i, "").replace(/^claude\s+/i, "");
  if (!activeLabel.toLowerCase().includes(label.toLowerCase())) {
    throw new Error(`Claude model selection did not stick (expected ${label}, got ${active}).`);
  }
  return activeLabel;
}

async function waitForComposer(page: Page, selector: string, timeout = 30_000): Promise<void> {
  await page.waitForSelector(selector, { timeout });
}

async function submitClaude(page: Page, prompt: string): Promise<string> {
  await waitForComposer(page, CLAUDE_COMPOSER_SELECTOR);
  const initialCount = await page.$$eval(".font-claude-response", (nodes) => nodes.length);
  const typed = await page.evaluate(
    ({ value, selector }) => {
      const editor = document.querySelector(selector);
      if (!(editor instanceof HTMLElement)) return false;
      editor.focus();
      document.execCommand("selectAll");
      document.execCommand("insertText", false, value);
      editor.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }),
      );
      // ProseMirror normalizes multi-line pastes (blocks, spacing), so exact
      // length equality is unreliable for long prompts; any real content is enough.
      return (editor.textContent?.trim().length ?? 0) > 0;
    },
    { value: prompt, selector: CLAUDE_COMPOSER_SELECTOR },
  );
  if (!typed) throw new Error("Claude prompt composer is not ready.");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (before) => {
      const responses = Array.from(document.querySelectorAll(".font-claude-response"));
      if (responses.length <= before) return false;
      const latest = responses.at(-1);
      const container = latest?.parentElement;
      return (
        container?.getAttribute("data-is-streaming") === "false" &&
        Boolean(latest?.textContent?.trim())
      );
    },
    { timeout: 120_000 },
    initialCount,
  );
  return page.$eval(".font-claude-response:last-of-type", (node) => node.textContent?.trim() ?? "");
}

async function submitGrok(page: Page, prompt: string): Promise<string> {
  await closeGrokOverlays(page);
  // A fresh tab takes seconds to hydrate the SPA composer; never race it with a fixed sleep.
  await waitForComposer(page, GROK_COMPOSER_SELECTOR);
  // Cookie dialogs hydrate asynchronously after the composer; dismiss them again before typing.
  await closeGrokOverlays(page);
  const initialCount = await page.$$eval(
    '[data-testid="assistant-message"]',
    (nodes) => nodes.length,
  );
  const typed = await page.evaluate(
    ({ value, selector }) => {
      const editor = document.querySelector(selector);
      if (!(editor instanceof HTMLElement)) return false;
      editor.focus();
      document.execCommand("selectAll");
      document.execCommand("insertText", false, value);
      editor.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }),
      );
      // ProseMirror normalizes multi-line pastes (blocks, spacing), so exact
      // length equality is unreliable for long prompts; any real content is enough.
      return (editor.textContent?.trim().length ?? 0) > 0;
    },
    { value: prompt, selector: GROK_COMPOSER_SELECTOR },
  );
  if (!typed) throw new Error("Grok prompt composer is not ready.");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const sent = await page.evaluate(() => {
    const button = Array.from(document.querySelectorAll("button")).find(
      (candidate) =>
        /^(send|invia)$/i.test(candidate.getAttribute("aria-label") ?? "") ||
        candidate.getAttribute("data-testid") === "chat-submit",
    );
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  });
  if (!sent) throw new Error("Grok send button is not available.");
  await page.waitForFunction(
    (before) => {
      const responses = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
      return responses.length > before && Boolean(responses.at(-1)?.textContent?.trim());
    },
    { timeout: 120_000 },
    initialCount,
  );
  let previous = "";
  let stable = 0;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const current = await page.$$eval(
      '[data-testid="assistant-message"]',
      (nodes) => nodes.at(-1)?.textContent?.trim() ?? "",
    );
    stable = current && current === previous ? stable + 1 : 0;
    if (stable >= 2) return current;
    previous = current;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return previous;
}

export function createProviderWebExecutor(): (
  runOptions: BrowserRunOptions,
) => Promise<BrowserRunResult> {
  return async (runOptions) => {
    assertProviderWebInputSupport(runOptions);
    if (runOptions.signal?.aborted) throw new BrowserRunCancelledError();
    const startedAt = Date.now();
    const target = resolveProviderWebTarget(runOptions.config?.desiredModel ?? "");
    const browserUrl = await resolveBrowserUrl(runOptions.config);
    let browser: Browser | undefined;
    let page: Page | undefined;
    const abortPage = () => {
      void page?.close().catch(() => undefined);
    };
    runOptions.signal?.addEventListener("abort", abortPage, { once: true });
    try {
      browser = await puppeteer.connect({ browserURL: browserUrl });
      if (runOptions.signal?.aborted) throw new BrowserRunCancelledError();
      page = await browser.newPage();
      if (runOptions.signal?.aborted) throw new BrowserRunCancelledError();
      await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      if (runOptions.signal?.aborted) throw new BrowserRunCancelledError();
      let selectedLabel = target.label;
      let selectionStatus: "switched" | "switched-best-effort" = "switched";
      let selectionVerified = true;
      let answerText: string;
      if (target.provider === "claude") {
        selectedLabel = await selectClaudeModel(page, target.label);
        answerText = await submitClaude(page, runOptions.prompt);
      } else {
        await closeGrokOverlays(page);
        const fastVisible =
          (await clickButtonByText(page, "Veloce")) || (await clickButtonByText(page, "Fast"));
        if (!fastVisible) {
          throw new Error(
            "Grok web mode selector is unavailable; refusing to submit an unverified model request.",
          );
        }
        selectedLabel = "Veloce/Fast";
        await page.keyboard.press("Escape");
        // The current Grok UI exposes the Veloce mode but not a stable selected
        // model identity. Record the choice as best-effort, never verified.
        selectionStatus = "switched-best-effort";
        selectionVerified = false;
        answerText = await submitGrok(page, runOptions.prompt);
      }
      const tookMs = Date.now() - startedAt;
      const selectionLabel = selectionVerified ? selectedLabel : `${selectedLabel} (unverified)`;
      runOptions.log?.(
        `[${target.provider}-web] Completed with ${selectionLabel} in ${tookMs}ms; account identity redacted.`,
      );
      return {
        answerText,
        answerMarkdown: answerText,
        tookMs,
        answerTokens: estimateTokenCount(answerText),
        answerChars: answerText.length,
        browserTransport: "cdp",
        chromeHost: new URL(browserUrl).hostname,
        chromePort: Number(new URL(browserUrl).port),
        tabUrl: page.url(),
        promptSubmitted: true,
        modelSelection: {
          requestedModel: runOptions.model ?? runOptions.config?.desiredModel ?? target.label,
          resolvedLabel: selectedLabel,
          strategy: "select",
          status: selectionStatus,
          verified: selectionVerified,
          source: "provider-web",
          capturedAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      if (runOptions.signal?.aborted) throw new BrowserRunCancelledError();
      throw error;
    } finally {
      runOptions.signal?.removeEventListener("abort", abortPage);
      if (page && !runOptions.config?.keepBrowser) await page.close().catch(() => undefined);
      await browser?.disconnect().catch(() => undefined);
    }
  };
}
