import type { ProviderDomAdapter, ProviderDomFlowContext } from "../providerDomFlow.js";
import { joinSelectors } from "../providerDomFlow.js";

const UI_TIMEOUT_MS = 60_000;
const RESPONSE_TIMEOUT_MS = 10 * 60_000;

export type Gemini4DomTier = "Hydrogen" | "Neon" | "Carbon";
export type Gemini4DomThinkingLevel = "low" | "medium" | "high";

/** Selection read back from the page; only set when both tier and level were confirmed. */
export interface Gemini4DomSelectionResult {
  tier: Gemini4DomTier;
  level: Gemini4DomThinkingLevel;
  tierStatus: "already-selected" | "switched";
  levelStatus: "already-selected" | "switched";
  buttonLabel: string;
  verified: true;
}

interface GeminiDomProviderState {
  thinkingMode?: "deep-think" | "extended-thinking";
  gemini4?: { tier: Gemini4DomTier; level: Gemini4DomThinkingLevel };
  gemini4Result?: Gemini4DomSelectionResult;
  /** Connected apps to mention before the prompt. */
  apps?: string[];
  /** never: stop on a tool consent prompt; once: click only "Allow once". */
  appConsent?: "never" | "once";
  appConsentApprovals?: number;
  inputTimeoutMs?: number;
  timeoutMs?: number;
}

export const GEMINI_THINKING_SELECTORS = {
  input: [
    "rich-textarea .ql-editor",
    '[role="textbox"][aria-label*="prompt" i]',
    'div[contenteditable="true"]',
  ],
  sendButton: ["button.send-button", 'button[aria-label="Send message"]'],
  toolsButton: ["button.toolbox-drawer-button", 'button[aria-label="Tools"]'],
  modeButton: ['[data-test-id="bard-mode-menu-button"]'],
  modeMenu: ['[data-test-id="gem-mode-menu"][data-visible="true"]'],
  modeOption: ['[role="menuitemradio"]'],
  modeSubmenu: ['[role="menuitem"]'],
  toolsMenuItem: ['[role="menuitemcheckbox"]', ".toolbox-drawer-item-list-button"],
  thinkingActive: [".toolbox-drawer-item-deselect-button", 'button[aria-label*="Deselect"]'],
  uploadButton: ['button[aria-label="Open upload file menu"]', ".upload-card-button"],
  uploadMenuItem: ['[role="menuitem"]'],
  uploadTrigger: [".hidden-local-file-upload-button", ".hidden-local-upload-button"],
  uploaderContainer: [".uploader-button-container", ".file-uploader"],
  uploaderElement: ["uploader.upload-button"],
  userTurnAttachment: [".file-preview-container"],
  responseTurn: ["model-response", '[data-test-id="model-response"]'],
  responseText: [
    "message-content",
    ".model-response-text message-content",
    "[data-model-response-turn-id]",
  ],
  responseComplete: [".response-footer.complete", '[data-testid="chat-response-action-bar"]'],
  userQuery: ["user-query"],
  userQueryText: ["user-query-content", ".query-text"],
  spinner: ['[role="progressbar"]'],
  thoughtsToggle: [".thoughts-header-button", '[data-test-id="thoughts-header-button"]'],
  thoughtsContent: ["model-thoughts", '[data-test-id="model-thoughts"]'],
  hasThoughts: [".has-thoughts"],
} as const;

function asSelectorLiteral(selectors: readonly string[]): string {
  return JSON.stringify(joinSelectors(selectors));
}

function readTimeouts(ctx: ProviderDomFlowContext): {
  uiTimeoutMs: number;
  responseTimeoutMs: number;
} {
  const state = ctx.state as GeminiDomProviderState | undefined;
  const uiTimeoutMs =
    typeof state?.inputTimeoutMs === "number" && Number.isFinite(state.inputTimeoutMs)
      ? Math.max(1_000, state.inputTimeoutMs)
      : UI_TIMEOUT_MS;
  const responseTimeoutMs =
    typeof state?.timeoutMs === "number" && Number.isFinite(state.timeoutMs)
      ? Math.max(1_000, state.timeoutMs)
      : RESPONSE_TIMEOUT_MS;
  return { uiTimeoutMs, responseTimeoutMs };
}

async function waitForUi(ctx: ProviderDomFlowContext): Promise<void> {
  ctx.log?.("[gemini-web] Waiting for Gemini UI to load...");
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  const { uiTimeoutMs } = readTimeouts(ctx);
  const uiDeadline = Date.now() + uiTimeoutMs;
  let uiReady = false;
  let sawLoginRedirect = false;

  while (Date.now() < uiDeadline) {
    const state = await ctx.evaluate<{ ready?: boolean; requiresLogin?: boolean }>(
      `(() => {
        const editor = document.querySelector(${inputSelector});
        const href = location.href || '';
        const bodyText = (document.body?.innerText || '').toLowerCase();
        const requiresLogin =
          href.includes('accounts.google.com') ||
          (bodyText.includes('sign in') && bodyText.includes('google'));
        return { ready: Boolean(editor), requiresLogin };
      })()`,
    );
    if (state?.ready) {
      uiReady = true;
      break;
    }
    if (state?.requiresLogin) {
      sawLoginRedirect = true;
    }
    await ctx.delay(1_000);
  }

  if (!uiReady) {
    if (sawLoginRedirect) {
      throw new Error("Gemini is showing a sign-in flow. Please sign in in Chrome and retry.");
    }
    throw new Error("Timed out waiting for Gemini UI prompt input to become ready.");
  }
}

function modeLabel(ctx: ProviderDomFlowContext): string {
  const gemini4 = (ctx.state as GeminiDomProviderState | undefined)?.gemini4;
  if (gemini4) return `Gemini 4 ${gemini4.tier}`;
  return ctx.state?.thinkingMode === "extended-thinking" ? "Extended Thinking" : "Deep Think";
}

// Keep the same matcher in selection and active-state verification.
function modeMatcher(ctx: ProviderDomFlowContext): string {
  const terms =
    ctx.state?.thinkingMode === "extended-thinking"
      ? ["extended thinking", "complex problem solving"]
      : ["deep think", "deep thinking", "max parallel reasoning"];
  return `const matchesMode = (item) => {
    const normalize = (value) => (value || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\\s+/g, ' ').trim();
    const signals = [item.textContent, item.getAttribute('aria-label'), item.getAttribute('data-test-id')];
    for (const child of item.querySelectorAll('[aria-label], [data-test-id]')) {
      signals.push(child.getAttribute('aria-label'), child.getAttribute('data-test-id'));
    }
    return signals.some(value => ${JSON.stringify(terms)}.some(term => normalize(value).includes(term)));
  };`;
}

const GEMINI4_POLL_INTERVAL_MS = 500;
const GEMINI4_MENU_TIMEOUT_MS = 10_000;
const GEMINI4_SUBMENU_RETRY_MS = 2_000;
const GEMINI4_TIERS: readonly Gemini4DomTier[] = ["Hydrogen", "Neon", "Carbon"];
const GEMINI4_LEVEL_TERMS: Record<Gemini4DomThinkingLevel, string[]> = {
  low: ["low", "basso", "bassa"],
  medium: ["medium", "medio", "media"],
  high: ["high", "alto", "alta"],
};
const GEMINI4_LEVEL_LABELS: Record<Gemini4DomThinkingLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};
// Row titles of the redesigned picker: a row that hit its limit replaces "4 Neon" with the reset time.
const GEMINI4_TIER_TITLES: Record<Gemini4DomTier, string[]> = {
  Hydrogen: ["everyday help", "aiuto quotidiano"],
  Neon: ["deeper analysis", "analisi più approfondita"],
  Carbon: ["code complex work", "codice e attività complesse"],
};
const THINKING_LEVEL_SUBMENU_TERMS = [
  "thinking level",
  "livello di ragionamento",
  "livello di pensiero",
];

// Shared page helpers: visible, word-normalized text, and per-option matchers.
function gemini4PageHelpers(tier: Gemini4DomTier, level: Gemini4DomThinkingLevel): string {
  return `const isVisible = (item) => item instanceof HTMLElement && item.getClientRects().length > 0;
    const words = (value) => (value || '').replace(/check_small/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9à-ù]+/g, ' ').trim().split(' ').filter(Boolean);
    const optionSignals = (item) => [item.textContent, item.getAttribute('aria-label')];
    const matchesTier = (item) => optionSignals(item).some(value => words(value).includes(${JSON.stringify(tier.toLowerCase())}) ||
      ${JSON.stringify(GEMINI4_TIER_TITLES[tier])}.some(title => words(value).join(' ').startsWith(title)));
    const matchesLevel = (item) => optionSignals(item).some(value => ${JSON.stringify(GEMINI4_LEVEL_TERMS[level])}.includes(words(value)[0]));
    const isUnavailable = (item) => item.hasAttribute('disabled') || item.getAttribute('aria-disabled') === 'true' ||
      (item.getAttribute('data-mode-id') || '').toLowerCase().includes('upsell');
    const clickItem = (item) => (item.querySelector(':scope > gem-menu-item-content') ?? item).click();
    const modeButtons = () => Array.from(document.querySelectorAll(${asSelectorLiteral(GEMINI_THINKING_SELECTORS.modeButton)})).filter(isVisible);
    const options = (matcher) => Array.from(document.querySelectorAll(${asSelectorLiteral(GEMINI_THINKING_SELECTORS.modeOption)})).filter(item => isVisible(item) && matcher(item));
    const levelSubmenus = () => Array.from(document.querySelectorAll(${asSelectorLiteral(GEMINI_THINKING_SELECTORS.modeSubmenu)})).filter(item =>
      isVisible(item) && (item.getAttribute('value') === 'thinking_level' ||
        ${JSON.stringify(THINKING_LEVEL_SUBMENU_TERMS)}.some(term => words(item.textContent).join(' ').startsWith(term))));`;
}

function gemini4ButtonWords(label: string | null | undefined): string[] {
  // "NeonHigh" (spans without a space) must read as "Neon High".
  return (label ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9à-ù]+/)
    .filter(Boolean);
}

/** True when the picker button names exactly this tier (a trailing level word is tolerated). */
export function gemini4ButtonShowsTier(
  label: string | null | undefined,
  tier: Gemini4DomTier,
): boolean {
  const words = gemini4ButtonWords(label);
  return GEMINI4_TIERS.every((candidate) =>
    candidate === tier
      ? words.includes(candidate.toLowerCase())
      : !words.includes(candidate.toLowerCase()),
  );
}

async function readGemini4ButtonLabel(ctx: ProviderDomFlowContext): Promise<string | null> {
  const label = await ctx.evaluate<string | null>(
    `(() => {
      const buttons = Array.from(document.querySelectorAll(${asSelectorLiteral(GEMINI_THINKING_SELECTORS.modeButton)}))
        .filter(item => item instanceof HTMLElement && item.getClientRects().length > 0);
      if (buttons.length !== 1) return null;
      const button = buttons[0];
      return button.querySelector(':scope > button')?.getAttribute('aria-label') ||
        button.getAttribute('aria-label') || button.textContent || null;
    })()`,
  );
  return typeof label === "string" ? label : null;
}

/** Best-effort post-response check: does the picker still name the requested tier? */
export async function readGemini4ActiveTier(
  ctx: ProviderDomFlowContext,
  tier: Gemini4DomTier,
): Promise<{ confirmed: boolean; buttonLabel: string | null }> {
  const buttonLabel = await readGemini4ButtonLabel(ctx);
  return { confirmed: gemini4ButtonShowsTier(buttonLabel, tier), buttonLabel };
}

async function selectGemini4Mode(
  ctx: ProviderDomFlowContext,
  target: { tier: Gemini4DomTier; level: Gemini4DomThinkingLevel },
): Promise<void> {
  const { tier, level } = target;
  const levelLabel = GEMINI4_LEVEL_LABELS[level];
  const helpers = gemini4PageHelpers(tier, level);
  const run = (body: string) => ctx.evaluate<string>(`(() => { ${helpers} ${body} })()`);
  // Gemini renders the picker and its menus after the editor: poll instead of fixed waits.
  const poll = async (
    attempt: () => Promise<string | undefined>,
    done: (result: string | undefined) => boolean,
    timeoutMs: number,
  ): Promise<string | undefined> => {
    const attempts = Math.max(1, Math.ceil(timeoutMs / GEMINI4_POLL_INTERVAL_MS));
    let result: string | undefined;
    for (let i = 0; i < attempts; i++) {
      result = await attempt();
      if (done(result)) return result;
      if (i < attempts - 1) await ctx.delay(GEMINI4_POLL_INTERVAL_MS);
    }
    return result;
  };
  const setPickerOpen = async (wantOpen: boolean) => {
    let clicked = false;
    const result = await poll(
      async () => {
        const status = await run(`const buttons = modeButtons();
          if (buttons.length !== 1) return 'not-found-or-ambiguous';
          const button = buttons[0].querySelector(':scope > button') ?? buttons[0];
          const menus = Array.from(document.querySelectorAll(${asSelectorLiteral(GEMINI_THINKING_SELECTORS.modeMenu)})).filter(isVisible);
          if (menus.length > 1) return 'not-found-or-ambiguous';
          const expanded = menus.length === 1 || button.getAttribute('aria-expanded') === 'true';
          if (expanded === ${wantOpen}) return 'ready';
          if (!${clicked}) button.click();
          return 'clicked';`);
        clicked ||= status === "clicked";
        return status;
      },
      (value) => value === "ready",
      wantOpen ? readTimeouts(ctx).uiTimeoutMs : GEMINI4_MENU_TIMEOUT_MS,
    );
    if (result !== "ready") {
      throw new Error(
        wantOpen
          ? "Unable to open the Gemini mode picker (bard-mode-menu-button not found or menu did not open)."
          : "Unable to close the Gemini mode picker; not sending.",
      );
    }
  };
  const openPicker = () => setPickerOpen(true);
  const closePicker = () => setPickerOpen(false);
  const openLevelSubmenu = async () => {
    const open = () =>
      run(`const items = levelSubmenus();
        if (items.length !== 1) return 'not-found-or-ambiguous';
        if (items[0].getAttribute('aria-expanded') !== 'true') clickItem(items[0]);
        return 'open';`);
    const isOpen = (value: string | undefined) => value === "open";
    let result = await poll(open, isOpen, GEMINI4_SUBMENU_RETRY_MS);
    if (result !== "open") {
      // Picking a tier may close the menu: reopen it once.
      await closePicker();
      await openPicker();
      result = await poll(open, isOpen, GEMINI4_MENU_TIMEOUT_MS);
    }
    if (result !== "open") {
      throw new Error('Gemini mode picker has no unique "Thinking level" entry; not sending.');
    }
  };
  const pick = (matcher: "matchesTier" | "matchesLevel") =>
    poll(
      () =>
        run(`const items = options(${matcher});
          if (items.length !== 1) return 'not-found-or-ambiguous';
          if (isUnavailable(items[0])) return 'unavailable:' + items[0].textContent.replace(/\\s+/g, ' ').trim();
          if (items[0].getAttribute('aria-checked') === 'true') return 'already-selected';
          clickItem(items[0]);
          return 'switched';`),
      (value) => value !== "not-found-or-ambiguous",
      GEMINI4_MENU_TIMEOUT_MS,
    );
  const readChecked = (matcher: "matchesTier" | "matchesLevel") =>
    poll(
      () =>
        run(`const items = options(${matcher});
          return items.length === 1 && !isUnavailable(items[0]) && items[0].getAttribute('aria-checked') === 'true' ? 'checked' : 'unconfirmed';`),
      (value) => value === "checked",
      GEMINI4_MENU_TIMEOUT_MS,
    );

  ctx.log?.(`[gemini-web] Selecting Gemini 4 ${tier} with ${levelLabel} thinking level...`);
  await openPicker();
  const tierStatus = await pick("matchesTier");
  if (tierStatus?.startsWith("unavailable:")) {
    await closePicker();
    throw new Error(
      `Gemini 4 ${tier} is not available on this Google account (${tierStatus.slice(12) || "upsell or disabled option"}); not selecting it.`,
    );
  }
  if (tierStatus !== "switched" && tierStatus !== "already-selected") {
    await closePicker();
    throw new Error(`Unable to find a unique Gemini 4 ${tier} option in the mode picker.`);
  }
  await ctx.delay(1_000);

  await openLevelSubmenu();
  const levelStatus = await pick("matchesLevel");
  if (levelStatus !== "switched" && levelStatus !== "already-selected") {
    await closePicker();
    throw new Error(
      `Unable to find a unique, enabled "${levelLabel}" thinking level for Gemini 4 ${tier}.`,
    );
  }
  await ctx.delay(800);
  await closePicker();

  // Read everything back from the page before any prompt is typed.
  const buttonLabel = await readGemini4ButtonLabel(ctx);
  if (!gemini4ButtonShowsTier(buttonLabel, tier)) {
    throw new Error(
      `Gemini mode picker reads "${buttonLabel ?? "(none)"}", not Gemini 4 ${tier}; not sending.`,
    );
  }
  const buttonWords = gemini4ButtonWords(buttonLabel);
  const buttonLevel = buttonWords.slice(buttonWords.indexOf(tier.toLowerCase()) + 1).join(" ");
  if (buttonLevel && !GEMINI4_LEVEL_TERMS[level].includes(buttonLevel)) {
    throw new Error(
      `Gemini mode picker reads "${buttonLabel}", not Gemini 4 ${tier} / ${levelLabel}; not sending.`,
    );
  }
  await openPicker();
  const tierChecked = await readChecked("matchesTier");
  await openLevelSubmenu();
  const levelChecked = await readChecked("matchesLevel");
  await closePicker();
  if (tierChecked !== "checked" || levelChecked !== "checked") {
    throw new Error(
      `Gemini 4 ${tier} / ${levelLabel} thinking level did not read back as selected; not sending.`,
    );
  }
  const state = ctx.state as GeminiDomProviderState | undefined;
  if (state) {
    state.gemini4Result = {
      tier,
      level,
      tierStatus,
      levelStatus,
      buttonLabel: buttonLabel ?? "",
      verified: true,
    };
  }
  ctx.log?.(`[gemini-web] Verified Gemini 4 ${tier} with ${levelLabel} thinking level.`);
}

async function selectMode(ctx: ProviderDomFlowContext): Promise<void> {
  const gemini4 = (ctx.state as GeminiDomProviderState | undefined)?.gemini4;
  if (gemini4) {
    await selectGemini4Mode(ctx, gemini4);
    return;
  }
  const label = modeLabel(ctx);
  const toolsButtonSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.toolsButton);
  const toolsClickResult = await ctx.evaluate<string>(
    `(() => {
      const btn = document.querySelector(${toolsButtonSelectors});
      if (btn instanceof HTMLElement) {
        btn.click();
        return 'clicked';
      }
      return 'not-found';
    })()`,
  );
  if (toolsClickResult !== "clicked") {
    throw new Error(`Unable to open Gemini tools menu; ${label} toggle is not accessible.`);
  }
  await ctx.delay(1_000);

  const itemSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.toolsMenuItem);
  const clickResult = await ctx.evaluate<string>(
    `(() => {
      ${modeMatcher(ctx)}
      const items = Array.from(document.querySelectorAll(${itemSelectors})).filter(item =>
        item instanceof HTMLElement && item.getClientRects().length > 0 &&
        !item.hasAttribute('disabled') && item.getAttribute('aria-disabled') !== 'true' && matchesMode(item));
      if (items.length !== 1) return 'not-found-or-ambiguous';
      if (items[0].getAttribute('aria-checked') !== 'true') items[0].click();
      return 'clicked';
    })()`,
  );
  if (clickResult !== "clicked") {
    throw new Error(`Unable to select "${label}" unambiguously from Gemini tools menu.`);
  }
  await ctx.delay(1_500);

  const activeSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.thinkingActive);
  const active = await ctx.evaluate<boolean>(
    `(() => {
      ${modeMatcher(ctx)}
      const active = Array.from(document.querySelectorAll(${activeSelectors})).filter(item =>
        item instanceof HTMLElement && item.getClientRects().length > 0);
      return active.length === 1 && matchesMode(active[0]);
    })()`,
  );
  if (!active) {
    throw new Error(`${label} did not appear selected after clicking the tools menu item.`);
  }
}

const APP_POLL_INTERVAL_MS = 500;
const APP_MENU_TIMEOUT_MS = 10_000;
const APP_CONSENT_ALLOW_ONCE = ["consenti una volta", "allow once"];

async function pollEvaluate<T>(
  ctx: ProviderDomFlowContext,
  expression: string,
  done: (value: T | undefined) => boolean,
  timeoutMs: number,
): Promise<T | undefined> {
  const attempts = Math.max(1, Math.ceil(timeoutMs / APP_POLL_INTERVAL_MS));
  let value = await ctx.evaluate<T>(expression);
  for (let i = 1; i < attempts && !done(value); i += 1) {
    await ctx.delay(APP_POLL_INTERVAL_MS);
    value = await ctx.evaluate<T>(expression);
  }
  return value;
}

function focusEditorAtEndExpression(inputSelector: string, clear: boolean): string {
  return `(() => {
    const editor = document.querySelector(${inputSelector});
    if (!(editor instanceof HTMLElement)) return 'no-editor';
    editor.focus();
    ${clear ? "editor.textContent = '';" : ""}
    if (typeof document.createRange === 'function' && typeof getSelection === 'function') {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    return 'focused';
  })()`;
}

/**
 * Mention connected Gemini apps (e.g. "Computer MCP") the way a user does: type "@<first word>",
 * click the menu entry whose text is exactly the app name, and confirm the chip in the editor.
 */
async function typePromptWithApps(
  ctx: ProviderDomFlowContext,
  apps: string[],
  insertText: (text: string) => Promise<void>,
  typeKeys: (text: string) => Promise<void>,
): Promise<void> {
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  const editorText = `(() => {
    const editor = document.querySelector(${inputSelector});
    return editor instanceof HTMLElement ? (editor.textContent || '') : null;
  })()`;
  for (const [index, app] of apps.entries()) {
    const focused = await ctx.evaluate<string>(
      focusEditorAtEndExpression(inputSelector, index === 0),
    );
    if (focused !== "focused") {
      throw new Error(`Failed to type Gemini prompt (status=${focused ?? "unknown"}).`);
    }
    // The mention menu reacts to key events only, not to Input.insertText. Keep the name's case.
    const mention = `@${app.split(/\s+/)[0]}`;
    const before = (await ctx.evaluate<string | null>(editorText)) ?? "";
    await typeKeys(mention);
    const pickExpression = `(() => {
      const normalize = (value) => (value || '').replace(/[\\uFEFF\\s]+/g, ' ').trim().toLowerCase();
      const editor = document.querySelector(${inputSelector});
      if (!editor || normalize(editor.textContent) !== normalize(${JSON.stringify(before + mention)})) {
        return JSON.stringify({ status: 'editor-changed' });
      }
      // Closed menus (e.g. "Upload & tools") keep their rows in the DOM: count only rows really shown.
      const isShown = (item) => {
        if (!(item instanceof HTMLElement) || item.getClientRects().length === 0) return false;
        if (typeof item.closest === 'function' && item.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
        if (typeof getComputedStyle === 'function') {
          const style = getComputedStyle(item);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        }
        const rect = typeof item.getBoundingClientRect === 'function' ? item.getBoundingClientRect() : null;
        return !rect || (rect.width > 0 && rect.height > 0);
      };
      // Rows can carry icon ligatures or a subtitle: accept any visible line equal to the name.
      const labels = (item) => [
        normalize(item.textContent),
        normalize(item.getAttribute('aria-label')),
        ...String(typeof item.innerText === 'string' ? item.innerText : '').split('\\n').map(normalize),
      ].filter(Boolean);
      const items = Array.from(document.querySelectorAll('[role="menuitem"]')).filter(isShown);
      const matches = items.filter((item) => labels(item).includes(${JSON.stringify(app.toLowerCase())}));
      if (matches.length === 1) {
        matches[0].click();
        return JSON.stringify({ status: 'clicked' });
      }
      return JSON.stringify({
        status: matches.length > 1 ? 'ambiguous' : 'missing',
        offered: items.map((item) => labels(item)[0]).slice(0, 10),
        editor: (editor ? editor.textContent || '' : '').replace(/[\\uFEFF\\s]+/g, ' ').trim().slice(0, 60),
      });
    })()`;
    const raw = await pollEvaluate<string>(
      ctx,
      pickExpression,
      (value) =>
        typeof value === "string" &&
        (value.includes('"clicked"') || value.includes('"editor-changed"')),
      APP_MENU_TIMEOUT_MS,
    );
    const picked = JSON.parse(raw ?? "{}") as {
      status?: string;
      offered?: string[];
      editor?: string;
    };
    if (picked.status === "editor-changed") {
      throw new Error(
        "Gemini prompt changed while typing the app mention; another input may have interfered. Not sending.",
      );
    }
    if (picked.status !== "clicked") {
      throw new Error(
        `Gemini app menu does not offer exactly "${app}" (${picked.status ?? "missing"} after ${APP_MENU_TIMEOUT_MS / 1000} s; visible: ${picked.offered?.join(", ") || "none"}; editor: "${picked.editor ?? ""}"); not sending.`,
      );
    }
    const chipText = await pollEvaluate<string | null>(
      ctx,
      editorText,
      (value) => Boolean(value?.includes(app)),
      5_000,
    );
    if (!chipText?.includes(app)) {
      throw new Error(`Gemini app "${app}" did not appear as a chip in the prompt; not sending.`);
    }
    ctx.log?.(`[gemini-web] Mentioned Gemini app "${app}".`);
  }
  await ctx.evaluate<string>(focusEditorAtEndExpression(inputSelector, false));
  await insertText(` ${ctx.prompt}`);
  const finalText = (await ctx.evaluate<string | null>(editorText)) ?? "";
  const withoutChips = apps.reduce((text, app) => text.replace(app, ""), finalText);
  if (
    !apps.every((app) => finalText.includes(app)) ||
    withoutChips.replace(/[\uFEFF\s]+/g, "").length === 0
  ) {
    throw new Error("Gemini prompt with app mentions did not type correctly; not sending.");
  }
  await ctx.delay(500);
}

async function typePrompt(ctx: ProviderDomFlowContext): Promise<void> {
  ctx.log?.("[gemini-web] Typing prompt...");
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  const apps = ((ctx.state as GeminiDomProviderState | undefined)?.apps ?? []).filter(Boolean);
  if (apps.length > 0) {
    if (!ctx.insertText || !ctx.typeKeys) {
      throw new Error("Gemini app mentions need trusted keyboard input (CDP Input domain).");
    }
    await typePromptWithApps(ctx, apps, ctx.insertText, ctx.typeKeys);
    return;
  }
  if (ctx.insertText) {
    // Gemini's Quill editor ignores synthetic execCommand input; use trusted insertion.
    const focusResult = await ctx.evaluate<string>(
      `(() => {
        const editor = document.querySelector(${inputSelector});
        if (!(editor instanceof HTMLElement)) return 'no-editor';
        editor.focus();
        editor.textContent = '';
        return 'focused';
      })()`,
    );
    if (focusResult !== "focused") {
      throw new Error(`Failed to type Gemini prompt (status=${focusResult ?? "unknown"}).`);
    }
    await ctx.insertText(ctx.prompt);
    const inserted = await ctx.evaluate<string>(
      `(() => {
        const editor = document.querySelector(${inputSelector});
        if (!(editor instanceof HTMLElement)) return 'no-editor';
        return (editor.textContent || '').trim().length > 0 ? 'typed' : 'empty';
      })()`,
    );
    if (inserted !== "typed") {
      throw new Error(`Failed to type Gemini prompt (status=${inserted ?? "unknown"}).`);
    }
    await ctx.delay(500);
    return;
  }
  const typeResult = await ctx.evaluate<string>(
    `(() => {
      const editor = document.querySelector(${inputSelector});
      if (!(editor instanceof HTMLElement)) return 'no-editor';
      editor.focus();
      editor.textContent = '';
      if (typeof document.execCommand === 'function') {
        document.execCommand('insertText', false, ${JSON.stringify(ctx.prompt)});
      } else {
        editor.textContent = ${JSON.stringify(ctx.prompt)};
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(ctx.prompt)} }));
      }
      const typed = (editor.textContent || '').trim().length > 0;
      return typed ? 'typed' : 'empty';
    })()`,
  );
  if (typeResult !== "typed") {
    throw new Error(`Failed to type Gemini prompt (status=${typeResult ?? "unknown"}).`);
  }
  await ctx.delay(500);
}

async function submitPrompt(ctx: ProviderDomFlowContext): Promise<void> {
  ctx.log?.("[gemini-web] Sending prompt...");
  const inputSelector = asSelectorLiteral(GEMINI_THINKING_SELECTORS.input);
  const sendButtonSelectors = asSelectorLiteral(GEMINI_THINKING_SELECTORS.sendButton);
  const sendResult = await ctx.evaluate<string>(
    `(() => {
      const btn = document.querySelector(${sendButtonSelectors});
      if (btn instanceof HTMLElement) {
        btn.click();
        return 'clicked';
      }
      const editor = document.querySelector(${inputSelector});
      if (editor instanceof HTMLElement) {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
        return 'enter';
      }
      return 'not-found';
    })()`,
  );
  if (sendResult !== "clicked" && sendResult !== "enter") {
    throw new Error("Failed to submit prompt in Gemini thinking mode (send control not found).");
  }
}

async function waitForResponse(ctx: ProviderDomFlowContext): Promise<{ text: string }> {
  ctx.log?.(`[gemini-web] Waiting for ${modeLabel(ctx)} response (this may take a while)...`);
  const responseTurnSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.responseTurn);
  const responseTextSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.responseText);
  const responseCompleteSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.responseComplete);
  const spinnerSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.spinner);
  const { responseTimeoutMs } = readTimeouts(ctx);
  const responseDeadline = Date.now() + responseTimeoutMs;
  let lastLog = 0;
  let responseText = "";
  let cardOnlyPolls = 0;
  let consecutiveClicks = 0;
  let sinceClick = 0;

  while (Date.now() < responseDeadline) {
    const payload = await ctx.evaluate<string>(
      `(() => {
        const turns = document.querySelectorAll(${responseTurnSel});
        if (turns.length === 0) return JSON.stringify({ status: 'waiting' });
        const lastTurn = turns[turns.length - 1];
        // A tool consent card can sit in an otherwise "complete" turn: it is never the answer.
        const allowOnce = Array.from(lastTurn.querySelectorAll('button')).filter((button) =>
          ${JSON.stringify(APP_CONSENT_ALLOW_ONCE)}.includes((button.textContent || '').trim().toLowerCase()));
        const question = (lastTurn.textContent || '').match(/(consenti a gemini di usare|allow gemini to use)[^?]*\\?/i);
        if (allowOnce.length > 0) {
          return JSON.stringify({
            status: 'consent',
            question: question ? question[0] : null,
            fresh: allowOnce.some((button) => !button.hasAttribute('data-oracle-consented')),
          });
        }
        // Between two consent cards the turn can hold only the card text: never an answer.
        if (question) {
          const rest = (lastTurn.querySelector(${responseTextSel})?.textContent || lastTurn.textContent || '')
            .replace(question[0], '')
            .replace(/non consentire|consenti una volta|consenti sempre|don't allow|allow once|always allow|[\\s/]/gi, '');
          if (rest.length === 0) return JSON.stringify({ status: 'consent-card', question: question[0] });
        }
        const footer = lastTurn.querySelector(${responseCompleteSel});
        const content = lastTurn.querySelector(${responseTextSel});
        const text = content?.textContent?.trim() ?? '';
        const lower = text.toLowerCase();
        if (lower.includes('generating your response') || lower.includes('check back later') || lower.includes("i'm on it")) {
          return JSON.stringify({ status: 'generating' });
        }
        if (footer && text.length > 0) {
          return JSON.stringify({ status: 'done', text });
        }
        const spinners = lastTurn.querySelectorAll(${spinnerSel});
        const visibleSpinners = Array.from(spinners).filter((s) => s instanceof HTMLElement && s.offsetParent !== null);
        if (text.length > 0 && visibleSpinners.length === 0 && !footer) {
          return JSON.stringify({ status: 'streaming' });
        }
        return JSON.stringify({ status: 'generating' });
      })()`,
    );

    let parsed: { status?: string; text?: string; question?: string | null; fresh?: boolean } = {};
    try {
      parsed = JSON.parse(payload ?? "{}") as typeof parsed;
    } catch {
      // ignore parse errors while polling
    }
    // Outside the parse guard: a refused consent must stop the run.
    if (parsed.status === "consent") {
      cardOnlyPolls = 0;
      sinceClick += 1;
      // A fresh card is approved at once; the same clicked card gets one retry after 3 polls.
      if (parsed.fresh || sinceClick > 3) {
        if (++consecutiveClicks > 12) {
          throw new Error(
            `Gemini app tool consent did not clear after ${consecutiveClicks - 1} "Allow once" clicks.`,
          );
        }
        await handleAppConsent(ctx, parsed.question ?? null, responseTurnSel);
        sinceClick = 0;
      }
      await ctx.delay(1_500);
      continue;
    }
    if (parsed.status === "consent-card") {
      // Wait for the next card or the real answer; never save the card as the answer.
      if (++cardOnlyPolls > 20) {
        throw new Error(
          `Gemini returned only a tool consent card ("${parsed.question ?? "tool call"}") with no usable "Allow once" button.`,
        );
      }
      await ctx.delay(1_500);
      continue;
    }
    consecutiveClicks = 0;
    cardOnlyPolls = 0;
    {
      if (parsed.status === "done" && typeof parsed.text === "string" && parsed.text.length > 0) {
        responseText = parsed.text;
        break;
      }
      const now = Date.now();
      if (now - lastLog > 10_000) {
        ctx.log?.(
          `[gemini-web] ${modeLabel(ctx)} still generating... (${parsed.status ?? "unknown"})`,
        );
        lastLog = now;
      }
    }
    await ctx.delay(3_000);
  }

  if (!responseText) {
    throw new Error(
      `${modeLabel(ctx)} timed out waiting for response (${Math.ceil(responseTimeoutMs / 1000)} seconds).`,
    );
  }
  return { text: responseText };
}

async function handleAppConsent(
  ctx: ProviderDomFlowContext,
  question: string | null,
  responseTurnSel: string,
): Promise<void> {
  const state = ctx.state as GeminiDomProviderState | undefined;
  const label = question ?? "a tool call";
  if (state?.appConsent !== "once") {
    throw new Error(
      `Gemini app tool consent required ("${label}"); not approving. Rerun with --gemini-app-consent once to allow each call once.`,
    );
  }
  // Only the exact "Allow once" button: never "Always allow".
  const clicked = await ctx.evaluate<string>(
    `(() => {
      const turns = document.querySelectorAll(${responseTurnSel});
      const lastTurn = turns[turns.length - 1];
      if (!lastTurn) return 'no-turn';
      const onceButtons = Array.from(lastTurn.querySelectorAll('button')).filter((candidate) =>
        ${JSON.stringify(APP_CONSENT_ALLOW_ONCE)}.includes((candidate.textContent || '').trim().toLowerCase()));
      const button = onceButtons.find((candidate) => !candidate.hasAttribute('data-oracle-consented')) || onceButtons[0];
      if (!(button instanceof HTMLElement)) return 'not-found';
      button.setAttribute('data-oracle-consented', 'true');
      button.click();
      return 'clicked';
    })()`,
  );
  if (clicked !== "clicked") {
    throw new Error(
      `Unable to click "Allow once" for Gemini app tool consent (${clicked ?? "unknown"}).`,
    );
  }
  if (state) state.appConsentApprovals = (state.appConsentApprovals ?? 0) + 1;
  ctx.log?.(`[gemini-web] Allowed once: ${label}`);
}

async function extractThoughts(ctx: ProviderDomFlowContext): Promise<string | null> {
  const thoughtsToggleSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.thoughtsToggle);
  const thoughtsContentSel = asSelectorLiteral(GEMINI_THINKING_SELECTORS.thoughtsContent);

  const thinkResult = await ctx.evaluate<string>(
    `(() => {
      const toggle = document.querySelector(${thoughtsToggleSel});
      if (!(toggle instanceof HTMLElement)) return 'no-toggle';
      toggle.click();
      return 'clicked';
    })()`,
  );
  if (thinkResult !== "clicked") {
    return null;
  }

  await ctx.delay(1_500);
  const extractedThoughts = await ctx.evaluate<string>(
    `(() => {
      const el = document.querySelector(${thoughtsContentSel});
      if (!el) return '';
      const full = el.textContent?.trim() ?? '';
      const btn = el.querySelector('.thoughts-header-button, [data-test-id="thoughts-header-button"]');
      const btnText = btn?.textContent?.trim() ?? '';
      if (btnText && full.startsWith(btnText)) {
        return full.slice(btnText.length).trim();
      }
      return full;
    })()`,
  );
  return typeof extractedThoughts === "string" && extractedThoughts.length > 0
    ? extractedThoughts
    : null;
}

export const geminiThinkingDomProvider: ProviderDomAdapter = {
  providerName: "gemini-web",
  waitForUi,
  selectMode,
  typePrompt,
  submitPrompt,
  waitForResponse,
  extractThoughts,
};
