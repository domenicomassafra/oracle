import path from "node:path";
import type {
  BrowserRunOptions,
  BrowserRunResult,
  BrowserLogger,
  CookieParam,
} from "../browser/types.js";
import { getCookies } from "@steipete/sweet-cookie";
import { loadUserConfig } from "../config.js";
import { runProviderDomFlow } from "../browser/providerDomFlow.js";
import { delay } from "../browser/utils.js";
import { enableFocusEmulation } from "../browser/focusEmulation.js";
import {
  downloadGeminiVideo,
  buildGeminiAppUrl,
  extractGeminiChatId,
  GEMINI_VIDEO_TOOL,
  runGeminiWebOnce,
  runGeminiWebWithFallback,
  resolveGeminiAccountPathPrefix,
  saveFirstGeminiImageFromOutput,
  waitForGeminiVideoUrl,
} from "./client.js";
import {
  geminiThinkingDomProvider,
  readGemini4ActiveTier,
  type Gemini4DomSelectionResult,
} from "../browser/providers/index.js";
import {
  GEMINI_4_WEB_TIERS,
  isGemini4WebModel,
  resolveGemini4ThinkingLevel,
  resolveGemini4WebModel,
  resolveGeminiWebModel,
  type Gemini4ThinkingLevel,
  type Gemini4WebModelId,
  type Gemini4WebTier,
  type GeminiWebModelId,
} from "./models.js";
import type { GeminiWebOptions, GeminiWebResponse } from "./types.js";
import { openGeminiBrowserSession } from "./browserSessionManager.js";
import { selectGeminiExecutionMode } from "./executionMode.js";
import type { IGeminiExecutionClient } from "./executionClients.js";

const GEMINI_COOKIE_NAMES = [
  "__Secure-1PSID",
  "__Secure-1PSIDTS",
  "__Secure-1PSIDCC",
  "__Secure-1PAPISID",
  "NID",
  "AEC",
  "SOCS",
  "__Secure-BUCKET",
  "__Secure-ENID",
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "__Secure-3PSID",
  "__Secure-3PSIDTS",
  "__Secure-3PAPISID",
  "SIDCC",
] as const;

const GEMINI_REQUIRED_COOKIES = ["__Secure-1PSID", "__Secure-1PSIDTS"] as const;

interface GeminiCookieLoadResult {
  cookieMap: Record<string, string>;
  warnings: string[];
}

function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

function resolveInvocationPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(process.cwd(), trimmed);
}

function resolveCookieDomain(cookie: { domain?: string; url?: string }): string | null {
  const rawDomain = cookie.domain?.trim();
  if (rawDomain) {
    return rawDomain.startsWith(".") ? rawDomain.slice(1) : rawDomain;
  }
  const rawUrl = cookie.url?.trim();
  if (rawUrl) {
    try {
      return new URL(rawUrl).hostname;
    } catch {
      return null;
    }
  }
  return null;
}

function pickCookieValue<
  T extends { name?: string; value?: string; domain?: string; path?: string; url?: string },
>(cookies: T[], name: string): string | undefined {
  const matches = cookies.filter(
    (cookie) => cookie.name === name && typeof cookie.value === "string",
  );
  if (matches.length === 0) return undefined;

  const preferredDomain = matches.find((cookie) => {
    const domain = resolveCookieDomain(cookie);
    return domain === "google.com" && (cookie.path ?? "/") === "/";
  });
  const googleDomain = matches.find((cookie) =>
    (resolveCookieDomain(cookie) ?? "").endsWith("google.com"),
  );
  return (preferredDomain ?? googleDomain ?? matches[0])?.value;
}

function buildGeminiCookieMap<
  T extends { name?: string; value?: string; domain?: string; path?: string; url?: string },
>(cookies: T[]): Record<string, string> {
  const cookieMap: Record<string, string> = {};
  for (const name of GEMINI_COOKIE_NAMES) {
    const value = pickCookieValue(cookies, name);
    if (value) cookieMap[name] = value;
  }
  return cookieMap;
}

function hasRequiredGeminiCookies(cookieMap: Record<string, string>): boolean {
  return GEMINI_REQUIRED_COOKIES.every((name) => Boolean(cookieMap[name]));
}

const GEMINI_CDP_COOKIE_URLS = [
  "https://gemini.google.com",
  "https://accounts.google.com",
  "https://www.google.com",
];

async function loadGeminiCookiesFromCDP(
  browserConfig: BrowserRunOptions["config"],
  authuser: string | undefined,
  log?: BrowserLogger,
): Promise<GeminiCookieLoadResult> {
  const session = await openGeminiBrowserSession({
    browserConfig,
    keepBrowserDefault: false,
    purpose: "Gemini manual-login cookie extraction (no keychain)",
    log,
  });
  try {
    const client = session.client;
    const { Network, Page, Runtime } = client;
    await Network.enable({});
    await Page.enable();

    log?.("[gemini-web] Navigating to the configured Gemini account for sign-in/cookie capture...");
    await Page.navigate({ url: buildGeminiAppUrl(authuser) });
    await delay(2_000);
    const pollTimeoutMs = 5 * 60_000;
    const pollIntervalMs = 2_000;
    const deadline = Date.now() + pollTimeoutMs;
    let lastNotice = 0;
    let cookieMap: Record<string, string> = {};

    while (Date.now() < deadline) {
      const { cookies } = await Network.getCookies({ urls: GEMINI_CDP_COOKIE_URLS });
      cookieMap = buildGeminiCookieMap(cookies);

      if (hasRequiredGeminiCookies(cookieMap)) {
        // Checked only after sign-in: signed out, Google redirects away from the app.
        if (authuser) {
          await Page.navigate({ url: buildGeminiAppUrl(authuser) });
          await delay(2_000);
          if (
            !Runtime ||
            typeof Runtime.enable !== "function" ||
            typeof Runtime.evaluate !== "function"
          ) {
            throw new Error(
              "Chrome Runtime domain unavailable to verify the configured Gemini account.",
            );
          }
          await Runtime.enable();
          const { result } = await Runtime.evaluate({
            expression: "location.href",
            returnByValue: true,
          });
          if (typeof result?.value !== "string") {
            throw new Error("Gemini did not expose its resolved account URL.");
          }
          resolveGeminiAccountPathPrefix(result.value, authuser);
        }
        log?.(`[gemini-web] Extracted ${Object.keys(cookieMap).length} Gemini cookie(s) via CDP.`);
        return { cookieMap, warnings: [] };
      }

      const now = Date.now();
      if (now - lastNotice > 10_000) {
        log?.(
          "[gemini-web] Waiting for Google sign-in... please sign in in the opened Chrome window.",
        );
        lastNotice = now;
      }

      await delay(pollIntervalMs);
    }

    throw new Error("Timed out waiting for Google sign-in (5 minutes). Please sign in and retry.");
  } finally {
    await session.close();
  }
}

type GeminiDomTarget =
  | { kind: "deep-think" | "extended-thinking" }
  | { kind: "gemini-4"; tier: Gemini4WebTier; level: Gemini4ThinkingLevel };

interface GeminiDomRunResult {
  text: string;
  thoughts: string | null;
  gemini4Selection?: Gemini4DomSelectionResult;
  gemini4PostCheck?: { confirmed: boolean; buttonLabel: string | null };
  /** "Allow once" clicks given to Gemini app tool consent prompts. */
  appApprovals?: number;
}

async function runGeminiThinkingViaBrowser(
  prompt: string,
  target: GeminiDomTarget,
  browserConfig: BrowserRunOptions["config"],
  authuser: string | undefined,
  log?: BrowserLogger,
  apps: { names: string[]; consent: "never" | "once" } = { names: [], consent: "never" },
): Promise<GeminiDomRunResult> {
  const purpose = target.kind === "gemini-4" ? `Gemini 4 ${target.tier}` : `Gemini ${target.kind}`;
  const session = await openGeminiBrowserSession({
    browserConfig,
    keepBrowserDefault: true,
    purpose,
    log,
  });
  try {
    const client = session.client;
    const { Runtime, Page, Input } = client;
    if (
      !Runtime ||
      typeof Runtime.enable !== "function" ||
      typeof Runtime.evaluate !== "function"
    ) {
      throw new Error("Chrome Runtime domain unavailable for Gemini thinking DOM automation.");
    }
    if (!Input || typeof Input.insertText !== "function") {
      throw new Error(
        "Chrome Input domain unavailable for Gemini DOM automation (Input.insertText is required to type the prompt).",
      );
    }
    if (!Page || typeof Page.enable !== "function" || typeof Page.navigate !== "function") {
      throw new Error("Chrome Page domain unavailable for Gemini thinking DOM automation.");
    }
    await Runtime.enable();
    await Page.enable();
    // A background tab is "hidden": Gemini freezes its animation and never reports completion.
    await enableFocusEmulation(client, log ?? (() => undefined), "Gemini tab");

    const evaluate = async <T>(expression: string): Promise<T | undefined> => {
      const { result } = await Runtime.evaluate({ expression, returnByValue: true });
      return result?.value as T | undefined;
    };

    log?.("[gemini-web] Navigating to gemini.google.com...");
    await Page.navigate({ url: buildGeminiAppUrl(authuser) });
    await delay(3_000);
    if (authuser) {
      const currentUrl = await evaluate<string>("location.href");
      if (!currentUrl) throw new Error("Gemini did not expose its resolved account URL.");
      resolveGeminiAccountPathPrefix(currentUrl, authuser);
    }

    const state: Record<string, unknown> = {
      inputTimeoutMs: browserConfig?.inputTimeoutMs,
      timeoutMs: browserConfig?.timeoutMs,
      apps: apps.names,
      appConsent: apps.consent,
      ...(target.kind === "gemini-4"
        ? { gemini4: { tier: target.tier, level: target.level } }
        : { thinkingMode: target.kind }),
    };
    const insertText = async (text: string): Promise<void> => {
      await Input.insertText({ text });
    };
    // Key events character by character: Gemini opens the @mention menu only for real keys.
    const typeKeys = async (text: string): Promise<void> => {
      if (typeof Input.dispatchKeyEvent !== "function") {
        throw new Error(
          "Chrome Input.dispatchKeyEvent is unavailable; cannot mention Gemini apps.",
        );
      }
      for (const char of text) {
        await Input.dispatchKeyEvent({
          type: "keyDown",
          key: char,
          text: char,
          unmodifiedText: char,
        });
        await Input.dispatchKeyEvent({ type: "keyUp", key: char });
        await delay(40);
      }
    };
    const flowContext = { prompt, evaluate, delay, log, state, insertText, typeKeys };
    const domResult = await runProviderDomFlow(geminiThinkingDomProvider, flowContext);

    log?.(`[gemini-web] Thinking response received (${domResult.text.length} chars).`);
    const appApprovals = Number(state.appConsentApprovals ?? 0);
    if (target.kind !== "gemini-4") {
      return { ...domResult, appApprovals };
    }
    let gemini4PostCheck: GeminiDomRunResult["gemini4PostCheck"];
    try {
      gemini4PostCheck = await readGemini4ActiveTier(flowContext, target.tier);
    } catch {
      gemini4PostCheck = { confirmed: false, buttonLabel: null };
    }
    if (!gemini4PostCheck.confirmed) {
      log?.(
        `[gemini-web] After the answer the mode picker reads "${gemini4PostCheck.buttonLabel ?? "(unreadable)"}", not Gemini 4 ${target.tier}.`,
      );
    }
    return {
      ...domResult,
      gemini4Selection: state.gemini4Result as Gemini4DomSelectionResult | undefined,
      gemini4PostCheck,
      appApprovals,
    };
  } finally {
    // The tab is Oracle's own: close it at the end of every run (explicit --browser-keep-browser keeps it).
    await session.close({ discardTab: true });
  }
}

async function loadGeminiCookiesFromInline(
  browserConfig: BrowserRunOptions["config"],
  log?: BrowserLogger,
): Promise<GeminiCookieLoadResult> {
  const inline = browserConfig?.inlineCookies;
  if (!inline || inline.length === 0) return { cookieMap: {}, warnings: [] };

  const cookieMap = buildGeminiCookieMap(
    inline.filter((cookie): cookie is CookieParam =>
      Boolean(cookie?.name && typeof cookie.value === "string"),
    ),
  );

  if (Object.keys(cookieMap).length > 0) {
    const source = browserConfig?.inlineCookiesSource ?? "inline";
    log?.(
      `[gemini-web] Loaded Gemini cookies from inline payload (${source}): ${Object.keys(cookieMap).length} cookie(s).`,
    );
  } else {
    log?.("[gemini-web] Inline cookie payload provided but no Gemini cookies matched.");
  }

  return { cookieMap, warnings: [] };
}

async function loadGeminiCookiesFromChrome(
  browserConfig: BrowserRunOptions["config"],
  log?: BrowserLogger,
): Promise<GeminiCookieLoadResult> {
  try {
    // Learned: Gemini web relies on Google auth cookies in the *browser* profile, not API keys.
    const profileCandidate =
      browserConfig?.chromeCookiePath ?? browserConfig?.chromeProfile ?? undefined;
    const profile =
      typeof profileCandidate === "string" && profileCandidate.trim().length > 0
        ? profileCandidate.trim()
        : undefined;

    const sources = [
      "https://gemini.google.com",
      "https://accounts.google.com",
      "https://www.google.com",
    ];

    const { cookies, warnings } = await getCookies({
      url: sources[0],
      origins: sources,
      names: [...GEMINI_COOKIE_NAMES],
      browsers: ["chrome"],
      mode: "merge",
      chromeProfile: profile,
      timeoutMs: 5_000,
    });
    if (warnings.length && log?.verbose) {
      log(`[gemini-web] Cookie warnings:\n- ${warnings.join("\n- ")}`);
    }

    const cookieMap = buildGeminiCookieMap(cookies);

    log?.(
      `[gemini-web] Loaded Gemini cookies from Chrome (node): ${Object.keys(cookieMap).length} cookie(s).`,
    );
    return { cookieMap, warnings };
  } catch (error) {
    log?.(
      `[gemini-web] Failed to load Chrome cookies via node: ${error instanceof Error ? error.message : String(error ?? "")}`,
    );
    return { cookieMap: {}, warnings: [] };
  }
}

function formatGeminiCookieError(warnings: string[]): string {
  const base =
    "Gemini browser mode requires Chrome cookies for google.com (missing __Secure-1PSID/__Secure-1PSIDTS).";
  const guidance =
    "Try --browser-manual-login or --browser-inline-cookies-file if local cookie extraction is unavailable.";
  if (warnings.length === 0) {
    return `${base} ${guidance}`;
  }
  return `${base}\nCookie read warnings:\n- ${warnings.join("\n- ")}\n${guidance}`;
}

async function loadGeminiCookies(
  browserConfig: BrowserRunOptions["config"],
  authuser: string | undefined,
  log?: BrowserLogger,
  options?: { preferManualNoKeychain?: boolean },
): Promise<GeminiCookieLoadResult> {
  const inlineResult = await loadGeminiCookiesFromInline(browserConfig, log);
  const hasInlineRequired = hasRequiredGeminiCookies(inlineResult.cookieMap);
  if (hasInlineRequired) {
    return inlineResult;
  }

  const manualNoKeychain =
    Boolean(
      browserConfig?.manualLogin || browserConfig?.attachRunning || browserConfig?.remoteChrome,
    ) || Boolean(options?.preferManualNoKeychain);
  if (manualNoKeychain) {
    log?.("[gemini-web] Using manual-login cookie extraction path (no keychain cookie read).");
    const cdpResult = await loadGeminiCookiesFromCDP(browserConfig, authuser, log);
    return {
      cookieMap: { ...cdpResult.cookieMap, ...inlineResult.cookieMap },
      warnings: [...inlineResult.warnings, ...cdpResult.warnings],
    };
  }

  if (browserConfig?.cookieSync === false && !hasInlineRequired) {
    log?.("[gemini-web] Cookie sync disabled and inline cookies missing Gemini auth tokens.");
    return inlineResult;
  }

  const chromeResult = await loadGeminiCookiesFromChrome(browserConfig, log);
  return {
    cookieMap: { ...chromeResult.cookieMap, ...inlineResult.cookieMap },
    warnings: [...inlineResult.warnings, ...chromeResult.warnings],
  };
}

async function resolveGeminiAuthuser(): Promise<string | undefined> {
  // Keep the raw Google account selector on the host. It must never enter
  // BrowserSessionConfig, remote payloads, or persisted session metadata.
  const { config } = await loadUserConfig({ includeProject: false });
  const selector: unknown = config.browser?.geminiAuthuser;
  if (selector == null) return undefined;
  if (typeof selector === "number") {
    if (!Number.isSafeInteger(selector) || selector < 0) {
      throw new Error(
        "browser.geminiAuthuser must be an email address or a non-negative integer account slot.",
      );
    }
    return String(selector);
  }
  if (typeof selector === "string") return selector.trim() || undefined;
  throw new Error(
    "browser.geminiAuthuser must be an email address or a non-negative integer account slot.",
  );
}

export function createGeminiWebExecutor(
  geminiOptions: GeminiWebOptions,
): (runOptions: BrowserRunOptions) => Promise<BrowserRunResult> {
  return async (runOptions: BrowserRunOptions): Promise<BrowserRunResult> => {
    const startTime = Date.now();
    const log = runOptions.log;

    log?.("[gemini-web] Starting Gemini web executor (TypeScript)");

    const requestedModel = runOptions.model ?? runOptions.config?.desiredModel;
    const gemini4Model: Gemini4WebModelId | null = resolveGemini4WebModel(requestedModel);
    const model: GeminiWebModelId | Gemini4WebModelId =
      gemini4Model ??
      resolveGeminiWebModel(requestedModel, log, {
        allowFallback:
          geminiOptions.browserMode !== "dom" && geminiOptions.allowModelFallback !== false,
      });
    // Resolve the level before any browser work so unsupported levels fail early.
    const gemini4Level = gemini4Model
      ? resolveGemini4ThinkingLevel(runOptions.config?.thinkingTime)
      : null;
    const geminiAuthuser = await resolveGeminiAuthuser();
    const generateImagePath = resolveInvocationPath(geminiOptions.generateImage);
    const editImagePath = resolveInvocationPath(geminiOptions.editImage);
    const generateVideoPath = resolveInvocationPath(geminiOptions.generateVideo);
    if (generateVideoPath && (generateImagePath || editImagePath)) {
      throw new Error("--generate-video cannot be combined with --generate-image or --edit-image.");
    }
    const outputPath = resolveInvocationPath(geminiOptions.outputPath);
    const attachmentPaths = (runOptions.attachments ?? []).map((attachment) => attachment.path);

    let prompt = runOptions.prompt;
    if (geminiOptions.aspectRatio && (generateImagePath || editImagePath || generateVideoPath)) {
      prompt = `${prompt} (aspect ratio: ${geminiOptions.aspectRatio})`;
    }
    if (geminiOptions.youtube) {
      prompt = `${prompt}\n\nYouTube video: ${geminiOptions.youtube}`;
    }
    if (generateImagePath && !editImagePath) {
      prompt = `Generate an image: ${prompt}`;
    }

    const modeSelection = selectGeminiExecutionMode({
      model,
      browserMode: geminiOptions.browserMode,
      attachmentPaths,
      generateImagePath,
      editImagePath,
      generateVideoPath,
    });
    const appNames = (geminiOptions.apps ?? []).map((name) => name.trim()).filter(Boolean);
    const appConsent = geminiOptions.appConsent ?? "never";
    if ((appNames.length > 0 || geminiOptions.appConsent) && modeSelection.mode !== "dom") {
      throw new Error(
        "--gemini-app needs the Gemini DOM transport: use a gemini-4-* model or --gemini-browser-mode dom.",
      );
    }

    const domClient: IGeminiExecutionClient = {
      mode: "dom",
      execute: async () => {
        const target: GeminiDomTarget =
          gemini4Model && gemini4Level
            ? { kind: "gemini-4", tier: GEMINI_4_WEB_TIERS[gemini4Model], level: gemini4Level }
            : { kind: model === "gemini-3-pro-deep-think" ? "deep-think" : "extended-thinking" };
        log?.(`[gemini-web] Using browser DOM automation for ${target.kind}.`);
        const browserResult = await runGeminiThinkingViaBrowser(
          prompt,
          target,
          runOptions.config,
          geminiAuthuser,
          log,
          { names: appNames, consent: appConsent },
        );
        const tookMs = Date.now() - startTime;
        let answerMarkdown = browserResult.text;
        if (geminiOptions.showThoughts && browserResult.thoughts) {
          answerMarkdown = `## Thinking\n\n${browserResult.thoughts}\n\n## Response\n\n${browserResult.text}`;
        }
        log?.(`[gemini-web] Completed in ${tookMs}ms`);
        const result: BrowserRunResult = {
          answerText: browserResult.text,
          answerMarkdown,
          tookMs,
          answerTokens: estimateTokenCount(browserResult.text),
          answerChars: browserResult.text.length,
        };
        if (appNames.length > 0 || geminiOptions.appConsent) {
          result.geminiApps = {
            apps: appNames,
            consent: appConsent,
            approvals: browserResult.appApprovals ?? 0,
          };
        }
        const selection = browserResult.gemini4Selection;
        if (gemini4Model && selection) {
          const capturedAt = new Date().toISOString();
          const levelLabel = { low: "Low", medium: "Medium", high: "High" }[selection.level];
          result.modelSelection = {
            requestedModel: gemini4Model,
            resolvedLabel: `Gemini 4 ${selection.tier}`,
            strategy: "strict",
            status: selection.tierStatus,
            verified: selection.verified,
            source: "gemini-mode-picker",
            capturedAt,
          };
          result.thinkingSelection = {
            requestedLevel: runOptions.config?.thinkingTime ?? "extended",
            status: selection.levelStatus,
            resolvedLabel: levelLabel,
            verified: selection.verified,
            strictFailClosed: true,
            targetModelKind: gemini4Model,
            observedModelKind: selection.tier,
            source: "gemini-mode-picker",
            capturedAt,
          };
          if (browserResult.gemini4PostCheck && !browserResult.gemini4PostCheck.confirmed) {
            result.warnings = [
              {
                code: "gemini-mode-changed-after-answer",
                severity: "warning",
                message: `Gemini mode picker no longer showed ${selection.tier} after the answer.`,
                details: { buttonLabel: browserResult.gemini4PostCheck.buttonLabel },
              },
            ];
          }
        }
        return result;
      },
    };

    const httpClient: IGeminiExecutionClient = {
      mode: "http",
      execute: async () => {
        if (isGemini4WebModel(model)) {
          throw new Error(`${model} has no verified Gemini web HTTP route.`);
        }
        runOptions.signal?.throwIfAborted();
        const useNoKeychainPath = Boolean(runOptions.config?.manualLogin);
        const cookieResult = await loadGeminiCookies(runOptions.config, geminiAuthuser, log, {
          preferManualNoKeychain: useNoKeychainPath,
        });
        if (!hasRequiredGeminiCookies(cookieResult.cookieMap)) {
          throw new Error(formatGeminiCookieError(cookieResult.warnings));
        }

        const configTimeout =
          typeof runOptions.config?.timeoutMs === "number" &&
          Number.isFinite(runOptions.config.timeoutMs)
            ? Math.max(1_000, runOptions.config.timeoutMs)
            : null;

        const defaultTimeoutMs = generateVideoPath
          ? 600_000
          : geminiOptions.youtube
            ? 240_000
            : geminiOptions.generateImage || geminiOptions.editImage
              ? 300_000
              : 120_000;

        const timeoutMs = Math.min(configTimeout ?? defaultTimeoutMs, 600_000);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        const deliverySignal = runOptions.signal
          ? AbortSignal.any([controller.signal, runOptions.signal])
          : controller.signal;

        let response: GeminiWebResponse;
        let savedImagePath: string | undefined;
        let submittedModel = model;

        try {
          if (editImagePath) {
            const intro = await runGeminiWebWithFallback({
              prompt: "Here is an image to edit",
              files: [editImagePath],
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            const editPrompt = `Use image generation tool to ${prompt}`;
            const out = await runGeminiWebWithFallback({
              prompt: editPrompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: intro.metadata,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            submittedModel = out.effectiveModel;
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: false,
              image_count: 0,
            };

            const resolvedOutputPath = outputPath ?? generateImagePath ?? "generated.png";
            const imageSave = await saveFirstGeminiImageFromOutput(
              out,
              cookieResult.cookieMap,
              resolvedOutputPath,
              deliverySignal,
            );
            response.has_images = imageSave.saved;
            response.image_count = imageSave.imageCount;
            savedImagePath = imageSave.path;
            if (!imageSave.saved) {
              throw new Error(
                `No images generated. Response text:\n${out.text || "(empty response)"}`,
              );
            }
          } else if (generateVideoPath) {
            // A queued Veo run answers with no candidate text, so skip the text-only success check.
            const out = await runGeminiWebOnce({
              prompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              tool: GEMINI_VIDEO_TOOL,
            });
            if (out.errorCode !== undefined || out.errorMessage) {
              throw new Error(
                `Gemini web video request failed: ${out.errorMessage ?? `error code ${out.errorCode}`}`,
              );
            }
            const cid = extractGeminiChatId(out.rawResponseText);
            if (!cid) {
              throw new Error(
                `Gemini web did not start a video (no chat id). Response text:\n${out.text || "(empty response)"}`,
              );
            }
            log?.(`[gemini-web] Video queued in chat ${cid}; waiting for it.`);
            const videoUrl = await waitForGeminiVideoUrl({
              cid,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              signal: deliverySignal,
              log,
            });
            await downloadGeminiVideo(
              videoUrl,
              cookieResult.cookieMap,
              generateVideoPath,
              deliverySignal,
              undefined,
              out.accountPathPrefix,
            );
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: false,
              image_count: 0,
            };
          } else if (generateImagePath) {
            const out = await runGeminiWebWithFallback({
              prompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            submittedModel = out.effectiveModel;
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: false,
              image_count: 0,
            };
            const imageSave = await saveFirstGeminiImageFromOutput(
              out,
              cookieResult.cookieMap,
              generateImagePath,
              deliverySignal,
            );
            response.has_images = imageSave.saved;
            response.image_count = imageSave.imageCount;
            savedImagePath = imageSave.path;
            if (!imageSave.saved) {
              throw new Error(
                `No images generated. Response text:\n${out.text || "(empty response)"}`,
              );
            }
          } else {
            const out = await runGeminiWebWithFallback({
              prompt,
              files: attachmentPaths,
              model,
              cookieMap: cookieResult.cookieMap,
              authuser: geminiAuthuser,
              chatMetadata: null,
              signal: deliverySignal,
              allowModelFallback: geminiOptions.allowModelFallback,
            });
            submittedModel = out.effectiveModel;
            response = {
              text: out.text ?? null,
              thoughts: geminiOptions.showThoughts ? out.thoughts : null,
              has_images: out.images.length > 0,
              image_count: out.images.length,
            };
          }
        } finally {
          clearTimeout(timeout);
        }

        const answerText = response.text ?? "";
        let answerMarkdown = answerText;

        if (geminiOptions.showThoughts && response.thoughts) {
          answerMarkdown = `## Thinking\n\n${response.thoughts}\n\n## Response\n\n${answerText}`;
        }

        if (generateVideoPath) {
          answerMarkdown += `\n\n*Generated video. Saved to: ${generateVideoPath}*`;
        }

        if (response.has_images && response.image_count > 0) {
          const imagePath = savedImagePath ?? (generateImagePath || outputPath || "generated.png");
          answerMarkdown += `\n\n*Generated ${response.image_count} image(s). Saved to: ${imagePath}*`;
        }

        const tookMs = Date.now() - startTime;
        log?.(`[gemini-web] Submitted model: ${submittedModel} (not verified by provider)`);
        log?.(`[gemini-web] Completed in ${tookMs}ms`);

        return {
          answerText,
          answerMarkdown,
          tookMs,
          answerTokens: estimateTokenCount(answerText),
          answerChars: answerText.length,
          modelSelection: {
            requestedModel: model,
            resolvedLabel: submittedModel,
            strategy: "select",
            status: submittedModel === model ? "skipped" : "switched-best-effort",
            // The Gemini web transport reports the submitted model, not an attested served model.
            verified: false,
            source: "gemini-web-client",
            capturedAt: new Date().toISOString(),
          },
        };
      },
    };

    if (model === "gemini-3-pro-deep-think" && modeSelection.mode === "http") {
      log?.(
        `[gemini-web] Deep Think DOM path skipped (${modeSelection.reasons.join(", ")} requested); using HTTP/header fallback path.`,
      );
    }

    const executionClient = modeSelection.mode === "dom" ? domClient : httpClient;
    return executionClient.execute();
  };
}
