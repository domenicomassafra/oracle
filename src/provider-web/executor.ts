import os from "node:os";
import path from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { readDevToolsPort } from "../browser/profileState.js";
import type { BrowserRunOptions, BrowserRunResult } from "../browser/types.js";
import type { ThinkingTimeLevel } from "../oracle/types.js";
import { estimateTokenCount } from "../browser/utils.js";
import { BrowserRunCancelledError } from "../oracle/errors.js";

type Provider = "claude" | "grok";

const CLAUDE_URL = "https://claude.ai/new";
const GROK_URL = "https://grok.com/?q=&reasoningMode=none&voice=false";

// Stable DOM attributes survive Italian/English browser-localized composer labels.
export const CLAUDE_COMPOSER_SELECTOR = '[contenteditable="true"][data-testid="chat-input"]';
export const GROK_COMPOSER_SELECTOR =
  '[data-query-bar-editor][contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"]';

/** Used when the run has no browser timeout; Extra/Max effort can think for minutes. */
const DEFAULT_RESPONSE_TIMEOUT_MS = 20 * 60_000;

/** Claude web rows that need purchased usage credits: refused, never clicked. */
const PAID_CLAUDE_WEB_MODELS = new Set(["Fable 5.2"]);

export function resolveProviderWebTarget(model: string): {
  provider: Provider;
  url: string;
  label: string;
} {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith("claude")) {
    // Accept dotted spellings such as claude-opus-5.5.
    const dashed = normalized.replace(/\./g, "-");
    const label = dashed.endsWith("fable-5-2")
      ? "Fable 5.2"
      : dashed.endsWith("opus-5-5")
        ? "Opus 5.5"
        : dashed.endsWith("sonnet-5-5")
          ? "Sonnet 5.5"
          : dashed.endsWith("haiku-5-5")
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

// ---- Model pickers (Claude: model + effort; Grok: mode) -------------------------------------
// Page functions below run inside the browser via page.evaluate, so each one is self-contained.

export type PickerEvaluate = <A, R>(fn: (arg: A) => R, arg: A) => Promise<R>;

export interface PickerDriver {
  evaluate: PickerEvaluate;
  pressEscape: () => Promise<void>;
  /** Real mouse hover (CDP Input.dispatchMouseEvent) over the element matching selector. */
  hover?: (selector: string) => Promise<void>;
  /** Real mouse click (CDP Input.dispatchMouseEvent) on the element matching selector. */
  click?: (selector: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

type PickResult =
  | "missing"
  | "ambiguous"
  | "paid"
  | "unavailable"
  | "already-selected"
  | "switched"
  | "checked"
  | "unchecked";

interface PickRequest {
  selector: string;
  match: "prefix" | "first-word";
  terms: string[];
  /** Options with another role (e.g. a plain menuitem "buy credits" row) are paid and refused. */
  requiredRole: string | null;
  /** Case-insensitive pattern marking a paid/upsell option; empty disables the check. */
  paid: string;
  click: boolean;
  /** Radix submenu triggers open on hover, not click(): mark the row and send pointer events. */
  hover?: boolean;
  /** Mark the row for a real mouse click by the driver instead of element.click(). */
  markOnly?: boolean;
}

const CLICK_MARK_SELECTOR = '[data-oracle-click="true"]';

const HOVER_MARK_SELECTOR = '[data-oracle-hover="true"]';

const PICKER_POLL_MS = 250;
const PICKER_TIMEOUT_MS = 10_000;
const SUBMENU_RETRY_MS = 2_000;
const EFFORT_READBACK_MS = 5_000;
const MENU_OPTION_SELECTOR = '[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"]';
const PAID_OPTION_PATTERN =
  "cr[eé]dit|acquista|buy|purchase|richiede|requires|upgrade|supergrok|abbonati|subscribe";

function readPickerLabelInPage(): string | null {
  const button = Array.from(document.querySelectorAll("button")).find((candidate) =>
    /^(model|modello):/i.test(candidate.getAttribute("aria-label") ?? ""),
  );
  if (!button) return null;
  return (button.getAttribute("aria-label") ?? "").replace(/^(model|modello):\s*/i, "").trim();
}

function openPickerInPage(): "open" | "missing" {
  const button = Array.from(document.querySelectorAll("button")).find((candidate) =>
    /^(model|modello):/i.test(candidate.getAttribute("aria-label") ?? ""),
  );
  if (!(button instanceof HTMLElement)) return "missing";
  if (button.getAttribute("aria-expanded") !== "true") button.click();
  return "open";
}

function pickMenuOptionInPage(request: PickRequest): PickResult {
  // innerText keeps the line break between a row's name and description
  // ("Opus 5.5\nPer lavori..."); textContent glues them ("Opus 5.5Per lavori...").
  const visibleText = (item: Element) =>
    (item instanceof HTMLElement && typeof item.innerText === "string"
      ? item.innerText
      : item.textContent) ?? "";
  const normalize = (value: string | null | undefined) =>
    (value ?? "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^claude /, "");
  // Only rows really shown: closed or animating-out menus can leave stale nodes behind.
  const shown = (item: Element) => {
    if (typeof item.getClientRects === "function" && item.getClientRects().length === 0)
      return false;
    if (typeof item.closest === "function" && item.closest('[aria-hidden="true"], [hidden]')) {
      return false;
    }
    return true;
  };
  const items = Array.from(document.querySelectorAll(request.selector)).filter((item) => {
    if (!shown(item)) return false;
    const text = normalize(visibleText(item));
    return request.match === "prefix"
      ? request.terms.some((term) => text === term || text.startsWith(`${term} `))
      : request.terms.includes(text.split(" ")[0] ?? "");
  });
  if (items.length === 0) return "missing";
  if (items.length > 1) return "ambiguous";
  const item = items[0];
  if (!(item instanceof HTMLElement)) return "missing";
  const checked = item.getAttribute("aria-checked") === "true";
  if (!request.click) return checked ? "checked" : "unchecked";
  if (request.requiredRole && item.getAttribute("role") !== request.requiredRole) return "paid";
  if (request.paid && new RegExp(request.paid, "i").test(visibleText(item))) return "paid";
  if (item.hasAttribute("disabled") || item.getAttribute("aria-disabled") === "true") {
    return "unavailable";
  }
  if (request.markOnly) {
    for (const marked of Array.from(document.querySelectorAll("[data-oracle-click]"))) {
      marked.removeAttribute("data-oracle-click");
    }
    item.setAttribute("data-oracle-click", "true");
    return "switched";
  }
  if (request.hover) {
    for (const marked of Array.from(document.querySelectorAll("[data-oracle-hover]"))) {
      marked.removeAttribute("data-oracle-hover");
    }
    item.setAttribute("data-oracle-hover", "true");
    const fire = (type: string) => {
      const Ctor =
        type.startsWith("pointer") && typeof PointerEvent === "function"
          ? PointerEvent
          : typeof MouseEvent === "function"
            ? MouseEvent
            : null;
      if (Ctor) item.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true }));
    };
    for (const type of ["pointerover", "pointerenter", "pointermove", "mouseover", "mouseenter"]) {
      fire(type);
    }
    item.focus();
    if (typeof KeyboardEvent === "function") {
      item.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true }),
      );
    }
    return "switched";
  }
  if (checked) return "already-selected";
  item.click();
  return "switched";
}

async function pollPicker<R>(
  driver: PickerDriver,
  attempt: () => Promise<R>,
  done: (result: R) => boolean,
  timeoutMs = PICKER_TIMEOUT_MS,
): Promise<R> {
  const attempts = Math.max(1, Math.ceil(timeoutMs / PICKER_POLL_MS));
  let result = await attempt();
  for (let i = 1; i < attempts && !done(result); i += 1) {
    await driver.sleep(PICKER_POLL_MS);
    result = await attempt();
  }
  return result;
}

const openPicker = (driver: PickerDriver) =>
  pollPicker(
    driver,
    () => driver.evaluate(openPickerInPage, null),
    (result) => result === "open",
  );
const readPickerLabel = (driver: PickerDriver) => driver.evaluate(readPickerLabelInPage, null);
const pick = (driver: PickerDriver, request: PickRequest, timeoutMs = PICKER_TIMEOUT_MS) =>
  pollPicker(
    driver,
    () => driver.evaluate(pickMenuOptionInPage, request),
    (result) => (request.click ? result !== "missing" : result === "checked"),
    timeoutMs,
  );
async function closePicker(driver: PickerDriver): Promise<void> {
  // Twice: once for an open submenu, once for the menu itself.
  await driver.pressEscape();
  await driver.pressEscape();
  await driver.sleep(300);
}

function words(value: string | null | undefined): string[] {
  return (value ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

export type ClaudeEffort = "low" | "medium" | "high" | "extra" | "max";

const CLAUDE_EFFORT_TERMS: Record<ClaudeEffort, string[]> = {
  low: ["basso", "low"],
  medium: ["medio", "medium"],
  high: ["alto", "high"],
  extra: ["extra"],
  max: ["max"],
};

/** --browser-thinking-time to the Claude "Impegno"/effort picker; null keeps the current effort. */
export function resolveClaudeEffort(
  level: ThinkingTimeLevel | null | undefined,
): ClaudeEffort | null {
  switch (level ?? null) {
    case null:
      return null;
    case "light":
      return "low";
    case "standard":
      return "medium";
    case "extended":
      return "high";
    case "heavy":
    case "extra-high":
      return "extra";
    case "max":
      return "max";
    default:
      throw new Error(
        `Claude web effort supports light, standard, extended, heavy/extra-high and max; got "${level}".`,
      );
  }
}

export interface ClaudeSelection {
  /** Picker label read back from the page, e.g. "Opus 5.5 Alto". */
  buttonLabel: string;
  modelStatus: "already-selected" | "switched";
  /** Effort word shown at the end of the picker label, when present. */
  effortLabel: string | null;
  effortStatus: "already-selected" | "switched" | "unverified" | null;
  effortVerified: boolean;
}

export async function selectClaudeModel(
  driver: PickerDriver,
  target: { label: string; effort: ClaudeEffort | null; strict: boolean },
): Promise<ClaudeSelection> {
  const { label, effort, strict } = target;
  const modelTerm = label.toLowerCase();
  if ((await openPicker(driver)) !== "open") {
    throw new Error("Claude model picker is not available in the signed-in session.");
  }
  const modelStatus = await pick(driver, {
    selector: MENU_OPTION_SELECTOR,
    match: "prefix",
    terms: [modelTerm],
    requiredRole: "menuitemradio",
    paid: PAID_OPTION_PATTERN,
    click: true,
  });
  if (modelStatus !== "switched" && modelStatus !== "already-selected") {
    await closePicker(driver);
    if (modelStatus === "paid") {
      throw new Error(
        `Claude web model ${label} requires paid usage credits on this account; refusing to select it.`,
      );
    }
    throw new Error(
      modelStatus === "missing"
        ? `Claude web model ${label} is not offered by this account.`
        : `Claude web model ${label} is ${modelStatus} in the picker; refusing to submit.`,
    );
  }
  await driver.sleep(300);

  const effortTerms = effort ? CLAUDE_EFFORT_TERMS[effort] : [];
  const effortRequest = (click: boolean): PickRequest => ({
    selector: '[role="menuitemradio"]',
    match: "first-word",
    terms: effortTerms,
    requiredRole: null,
    paid: "",
    click,
  });
  const openEffortSubmenu = async (): Promise<boolean> => {
    const request: PickRequest = {
      selector: '[role="menuitem"]',
      match: "first-word",
      terms: ["impegno", "effort"],
      requiredRole: null,
      paid: "",
      click: true,
      hover: true,
    };
    // Any effort row present means the submenu is open.
    const anyEffortRow: PickRequest = {
      selector: '[role="menuitemradio"]',
      match: "first-word",
      terms: Object.values(CLAUDE_EFFORT_TERMS).flat(),
      requiredRole: null,
      paid: "",
      click: false,
    };
    const rowsShownNow = async () =>
      (await driver.evaluate(pickMenuOptionInPage, anyEffortRow)) !== "missing";
    const rowsShown = async () =>
      (await pollPicker(
        driver,
        () => driver.evaluate(pickMenuOptionInPage, anyEffortRow),
        (value) => value !== "missing",
        SUBMENU_RETRY_MS,
      )) !== "missing";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt === 0 && (await rowsShownNow())) return true;
      if (attempt > 0) {
        // Choosing a model can close the menu: reopen it once.
        await closePicker(driver);
        if ((await openPicker(driver)) !== "open") return false;
      }
      const marked = await pick(
        driver,
        request,
        attempt === 0 ? SUBMENU_RETRY_MS : PICKER_TIMEOUT_MS,
      );
      if (marked !== "switched") continue;
      await driver.hover?.(HOVER_MARK_SELECTOR).catch(() => undefined);
      if (await rowsShown()) {
        // Let the submenu finish opening before its rows take clicks.
        await driver.sleep(500);
        return true;
      }
    }
    return false;
  };

  const effortShown = (value: string | null) => effortTerms.includes(words(value).at(-1) ?? "");
  // The picker label updates ~1-2 s after the choice: read it back before closing anything.
  const effortLabelShown = async () =>
    effortShown(
      await pollPicker(
        driver,
        () => readPickerLabel(driver),
        (value) => effortShown(value),
        EFFORT_READBACK_MS,
      ),
    );
  let effortStatus: ClaudeSelection["effortStatus"] = null;
  if (effort) {
    let picked = (await openEffortSubmenu()) ? await pick(driver, effortRequest(true)) : "missing";
    if (picked === "switched" && !(await effortLabelShown()) && driver.click) {
      // element.click() did not take: retry once with a real mouse click on the visible row.
      driver.log?.("[claude-web] Effort click did not register; retrying with a real mouse click.");
      if (!(await openEffortSubmenu())) {
        await closePicker(driver);
        if ((await openPicker(driver)) !== "open" || !(await openEffortSubmenu())) {
          picked = "missing";
        }
      }
      if (picked !== "missing") {
        const marked = await pick(driver, { ...effortRequest(true), markOnly: true });
        if (marked === "switched") {
          await driver.click(CLICK_MARK_SELECTOR).catch(() => undefined);
          await effortLabelShown();
        } else {
          picked = marked;
        }
      }
    }
    if (picked === "switched" || picked === "already-selected") {
      effortStatus = picked;
    } else {
      await closePicker(driver);
      if (strict) {
        throw new Error(
          `Claude effort "${effortTerms[0]}" is ${picked} in the picker; refusing to submit under strict model strategy.`,
        );
      }
      driver.log?.(`[claude-web] Effort "${effortTerms[0]}" is ${picked}; continuing unverified.`);
      effortStatus = "unverified";
    }
  }
  await closePicker(driver);

  // Read back from the page: label "<Model> <Effort>", then the checked menu entries.
  const buttonLabel =
    (await pollPicker(
      driver,
      () => readPickerLabel(driver),
      (value) =>
        Boolean(value?.toLowerCase().includes(modelTerm)) &&
        (effortStatus === null || effortStatus === "unverified" || effortShown(value)),
    )) ?? "";
  if (!buttonLabel.toLowerCase().includes(modelTerm)) {
    throw new Error(
      `Claude model selection did not stick (expected ${label}, got ${buttonLabel}).`,
    );
  }
  if ((await openPicker(driver)) !== "open") {
    throw new Error("Claude model picker could not be reopened to verify the selection.");
  }
  const modelChecked = await pick(driver, {
    selector: '[role="menuitemradio"]',
    match: "prefix",
    terms: [modelTerm],
    requiredRole: null,
    paid: "",
    click: false,
  });
  let effortVerified = false;
  if (modelChecked === "checked" && effortStatus && effortStatus !== "unverified") {
    effortVerified =
      effortShown(buttonLabel) &&
      (await openEffortSubmenu()) &&
      (await pick(driver, effortRequest(false))) === "checked";
  }
  await closePicker(driver);
  if (modelChecked !== "checked") {
    throw new Error(`Claude model ${label} did not read back as selected; refusing to submit.`);
  }
  if (effortStatus && effortStatus !== "unverified" && !effortVerified) {
    if (strict) {
      throw new Error(
        `Claude effort "${effortTerms[0]}" did not read back as selected (picker reads "${buttonLabel}"); refusing to submit.`,
      );
    }
    driver.log?.(`[claude-web] Effort did not read back as selected; continuing unverified.`);
    effortStatus = "unverified";
  }
  const shownEffort = buttonLabel
    .slice(buttonLabel.toLowerCase().indexOf(modelTerm) + modelTerm.length)
    .trim();
  return {
    buttonLabel,
    modelStatus,
    effortLabel: shownEffort || null,
    effortStatus,
    effortVerified,
  };
}

export interface GrokSelection {
  buttonLabel: string;
  status: "already-selected" | "switched";
}

const GROK_DEFAULT_MODE = { label: "Veloce", terms: ["veloce", "fast"] };

export async function selectGrokMode(
  driver: PickerDriver,
  mode: { label: string; terms: string[] } = GROK_DEFAULT_MODE,
): Promise<GrokSelection> {
  if ((await openPicker(driver)) !== "open") {
    throw new Error(
      "Grok web mode selector is unavailable; refusing to submit an unverified model request.",
    );
  }
  const request = (click: boolean): PickRequest => ({
    selector: '[role="menuitemcheckbox"], [role="menuitemradio"]',
    match: "first-word",
    terms: mode.terms,
    requiredRole: null,
    paid: click ? PAID_OPTION_PATTERN : "",
    click,
  });
  const status = await pick(driver, request(true));
  if (status !== "switched" && status !== "already-selected") {
    await closePicker(driver);
    throw new Error(
      status === "paid"
        ? `Grok mode ${mode.label} requires a paid SuperGrok plan; refusing to select it.`
        : `Grok mode ${mode.label} is ${status} in the picker; refusing to submit.`,
    );
  }
  await closePicker(driver);
  const buttonLabel =
    (await pollPicker(
      driver,
      () => readPickerLabel(driver),
      (value) => mode.terms.includes(words(value)[0] ?? ""),
    )) ?? "";
  if (!mode.terms.includes(words(buttonLabel)[0] ?? "")) {
    throw new Error(
      `Grok mode selection did not stick (expected ${mode.label}, got "${buttonLabel}").`,
    );
  }
  if ((await openPicker(driver)) !== "open") {
    throw new Error("Grok mode selector could not be reopened to verify the selection.");
  }
  const checked = await pick(driver, request(false));
  await closePicker(driver);
  if (checked !== "checked") {
    throw new Error(`Grok mode ${mode.label} did not read back as checked; refusing to submit.`);
  }
  return { buttonLabel, status };
}

async function waitForComposer(page: Page, selector: string, timeout = 30_000): Promise<void> {
  await page.waitForSelector(selector, { timeout });
}

function countClaudeResponsesInPage(): number {
  const current = document.querySelectorAll('[data-testid="assistant-message"]');
  return current.length > 0
    ? current.length
    : document.querySelectorAll(".font-claude-response").length;
}

/** True once the newest Claude answer (after `before` answers) has finished streaming. */
export function claudeResponseDoneInPage(before: number): boolean {
  const current = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
  const responses =
    current.length > 0 ? current : Array.from(document.querySelectorAll(".font-claude-response"));
  if (responses.length <= before) return false;
  const latest = responses.at(-1);
  const streaming =
    latest?.getAttribute("data-is-streaming") ??
    latest?.parentElement?.getAttribute("data-is-streaming");
  return streaming === "false" && Boolean(latest?.textContent?.trim());
}

/** Newest Claude answer: its .standard-markdown blocks, without the sr-only "Claude replied" heading. */
export function readLatestClaudeAnswerInPage(): string {
  const current = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
  const responses =
    current.length > 0 ? current : Array.from(document.querySelectorAll(".font-claude-response"));
  const latest = responses.at(-1);
  if (!latest) return "";
  const textOf = (node: Element) =>
    ((node as Element & { innerText?: string }).innerText ?? node.textContent ?? "").trim();
  const blocks = Array.from(latest.querySelectorAll(".standard-markdown"));
  if (blocks.length > 0) return blocks.map(textOf).filter(Boolean).join("\n\n");
  let text = textOf(latest);
  for (const hidden of Array.from(latest.querySelectorAll(".sr-only"))) {
    const hiddenText = textOf(hidden);
    if (hiddenText) text = text.replace(hiddenText, "");
  }
  return text.trim();
}

async function submitClaude(page: Page, prompt: string, timeoutMs: number): Promise<string> {
  await waitForComposer(page, CLAUDE_COMPOSER_SELECTOR);
  const initialCount = await page.evaluate(countClaudeResponsesInPage);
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
  // Extra/Max effort can think for many minutes: follow the run's timeout.
  await page.waitForFunction(claudeResponseDoneInPage, { timeout: timeoutMs }, initialCount);
  return page.evaluate(readLatestClaudeAnswerInPage);
}

/** Latest Grok answer without the "Grok" header line that innerText/textContent include. */
export function readLatestGrokAnswer(nodes: Element[]): string {
  const node = nodes.at(-1) as (Element & { innerText?: string }) | undefined;
  const raw = (typeof node?.innerText === "string" ? node.innerText : node?.textContent) ?? "";
  const lines = raw.trim().split("\n");
  if (lines.length > 1 && /^grok$/i.test(lines[0]?.trim() ?? "")) lines.shift();
  return lines.join("\n").trim();
}

/** True while Grok still offers to stop the answer it is writing. */
function grokIsGeneratingInPage(): boolean {
  return Array.from(document.querySelectorAll("button")).some((button) =>
    /^(stop|interrompi|ferma)( |$)/i.test(button.getAttribute("aria-label") ?? ""),
  );
}

/** An answer is final after 5 s unchanged with nothing generating; a cut answer is an error. */
export async function waitForStableAnswer(
  read: () => Promise<{ text: string; generating: boolean }>,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let previous = "";
  let since = Date.now();
  while (Date.now() < deadline) {
    const { text, generating } = await read();
    if (generating || !text || text !== previous) since = Date.now();
    else if (Date.now() - since >= 5_000) return text;
    previous = text;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Grok answer was still changing at the timeout; refusing a truncated answer.");
}

async function submitGrok(page: Page, prompt: string, timeoutMs: number): Promise<string> {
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
    { timeout: timeoutMs },
    initialCount,
  );
  return waitForStableAnswer(
    async () => ({
      text: await page.$$eval('[data-testid="assistant-message"]', readLatestGrokAnswer),
      generating: await page.evaluate(grokIsGeneratingInPage),
    }),
    timeoutMs,
  );
}

export function createProviderWebExecutor(): (
  runOptions: BrowserRunOptions,
) => Promise<BrowserRunResult> {
  return async (runOptions) => {
    assertProviderWebInputSupport(runOptions);
    if (runOptions.signal?.aborted) throw new BrowserRunCancelledError();
    const startedAt = Date.now();
    const target = resolveProviderWebTarget(runOptions.config?.desiredModel ?? "");
    if (target.provider === "claude" && PAID_CLAUDE_WEB_MODELS.has(target.label)) {
      // Refuse before opening anything: the paid row can navigate to a purchase page.
      throw new Error(
        `Claude web model ${target.label} requires paid usage credits on claude.ai; refusing it in browser mode (use --engine api).`,
      );
    }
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
      const activePage = page;
      const driver: PickerDriver = {
        // Page functions take one JSON-serializable argument and return plain values.
        evaluate: async (fn, arg) => {
          // claude.ai/new can replace its document right after load; retry on a fresh context.
          for (let attempt = 0; ; attempt += 1) {
            try {
              return (await activePage.evaluate(fn as (value: unknown) => unknown, arg)) as never;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (
                attempt >= 3 ||
                !/execution context was destroyed|context.*not found/i.test(message)
              ) {
                throw error;
              }
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
        },
        pressEscape: () => activePage.keyboard.press("Escape"),
        hover: (selector) => activePage.hover(selector),
        click: (selector) => activePage.click(selector),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        log: runOptions.log,
      };
      const strict = runOptions.config?.modelStrategy === "strict";
      const configuredTimeout = runOptions.config?.timeoutMs;
      const responseTimeoutMs =
        typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout)
          ? Math.max(30_000, configuredTimeout)
          : DEFAULT_RESPONSE_TIMEOUT_MS;
      const capturedAt = () => new Date().toISOString();
      let selectedLabel = target.label;
      let selectionStatus: "already-selected" | "switched" = "switched";
      let selectionVerified = true;
      let thinkingSelection: BrowserRunResult["thinkingSelection"];
      let answerText: string;
      if (target.provider === "claude") {
        const thinkingTime = runOptions.config?.thinkingTime;
        const effort = resolveClaudeEffort(thinkingTime);
        const selection = await selectClaudeModel(driver, { label: target.label, effort, strict });
        selectedLabel = selection.buttonLabel;
        selectionStatus = selection.modelStatus;
        if (thinkingTime && selection.effortStatus) {
          thinkingSelection = {
            requestedLevel: thinkingTime,
            status: selection.effortVerified ? selection.effortStatus : "unverified",
            resolvedLabel: selection.effortLabel,
            verified: selection.effortVerified,
            strictFailClosed: strict,
            targetModelKind: target.label,
            observedModelKind: target.label,
            source: "provider-web",
            capturedAt: capturedAt(),
          };
        }
        answerText = await submitClaude(page, runOptions.prompt, responseTimeoutMs);
      } else {
        await closeGrokOverlays(page);
        const selection = await selectGrokMode(driver);
        // Grok shows the mode (verified above), never the served model version: keep
        // the model record unverified instead of claiming grok-4.1.
        selectedLabel = `${selection.buttonLabel} mode (model version not shown)`;
        selectionStatus = selection.status;
        selectionVerified = false;
        runOptions.log?.(`[grok-web] Verified mode ${selection.buttonLabel} in the picker.`);
        answerText = await submitGrok(page, runOptions.prompt, responseTimeoutMs);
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
          strategy: strict ? "strict" : "select",
          status: selectionStatus,
          verified: selectionVerified,
          source: "provider-web",
          capturedAt: capturedAt(),
        },
        ...(thinkingSelection ? { thinkingSelection } : {}),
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
