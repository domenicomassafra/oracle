import { randomUUID } from "node:crypto";
import type { BrowserLogger } from "../browser/types.js";
import type { ThinkingTimeLevel } from "../oracle/types.js";

export type GeminiWebModelId =
  | "gemini-3.1-flash-lite"
  | "gemini-3.5-flash"
  | "gemini-3.1-pro"
  | "gemini-3-pro-deep-think";

/** Gemini 4 tiers exist on the web app only behind the mode picker (DOM transport). */
export type Gemini4WebModelId = "gemini-4-hydrogen" | "gemini-4-neon" | "gemini-4-carbon";
export type Gemini4WebTier = "Hydrogen" | "Neon" | "Carbon";
export type Gemini4ThinkingLevel = "low" | "medium" | "high";

export const GEMINI_4_WEB_TIERS: Record<Gemini4WebModelId, Gemini4WebTier> = {
  "gemini-4-hydrogen": "Hydrogen",
  "gemini-4-neon": "Neon",
  "gemini-4-carbon": "Carbon",
};

export function isGemini4WebModel(model: string): model is Gemini4WebModelId {
  return Object.hasOwn(GEMINI_4_WEB_TIERS, model);
}

export function resolveGemini4WebModel(
  desiredModel: string | null | undefined,
): Gemini4WebModelId | null {
  const normalized = (desiredModel ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
  return isGemini4WebModel(normalized) ? normalized : null;
}

/** Maps --browser-thinking-time to the Gemini 4 "Thinking level" picker; default High. */
export function resolveGemini4ThinkingLevel(
  thinkingTime: ThinkingTimeLevel | null | undefined,
): Gemini4ThinkingLevel {
  switch (thinkingTime ?? "extended") {
    case "light":
      return "low";
    case "standard":
      return "medium";
    case "extended":
    case "heavy":
      return "high";
    default:
      throw new Error(
        `Gemini 4 thinking level supports light (Low), standard (Medium), extended or heavy (High); got "${thinkingTime}".`,
      );
  }
}

export const DEFAULT_GEMINI_WEB_MODEL: GeminiWebModelId = "gemini-3.1-pro";
export const FALLBACK_GEMINI_WEB_MODEL: GeminiWebModelId = "gemini-3.1-flash-lite";

interface GeminiWebModelSpec {
  hash: string;
  modelCode: number;
  thinkingCode: number;
  capacity: number;
}

const MODEL_SPECS: Record<GeminiWebModelId, GeminiWebModelSpec> = {
  "gemini-3.1-flash-lite": {
    hash: "1d44b34bcaa1c04d",
    modelCode: 6,
    thinkingCode: 1,
    capacity: 2,
  },
  "gemini-3.5-flash": {
    hash: "56fdd199312815e2",
    modelCode: 1,
    thinkingCode: 1,
    capacity: 2,
  },
  "gemini-3.1-pro": {
    hash: "e6fa609c3fa255c0",
    modelCode: 3,
    thinkingCode: 1,
    capacity: 2,
  },
  "gemini-3-pro-deep-think": {
    hash: "e051ce1aa80aa576",
    modelCode: 5,
    thinkingCode: 2,
    capacity: 2,
  },
};

const clientId = randomUUID().toUpperCase();

export function buildGeminiWebModelHeader(model: GeminiWebModelId, webClientId = clientId): string {
  const spec = MODEL_SPECS[model];
  return JSON.stringify([
    1,
    null,
    null,
    null,
    spec.hash,
    null,
    null,
    1,
    [4, 5, 6, 8],
    null,
    null,
    spec.capacity,
    null,
    null,
    spec.modelCode,
    spec.thinkingCode,
    webClientId,
  ]);
}

export function getGeminiWebModelSelection(model: GeminiWebModelId): {
  modelCode: number;
  thinkingCode: number;
} {
  const { modelCode, thinkingCode } = MODEL_SPECS[model];
  return { modelCode, thinkingCode };
}

export function resolveGeminiWebModel(
  desiredModel: string | null | undefined,
  log?: BrowserLogger,
  options: { allowFallback?: boolean } = {},
): GeminiWebModelId {
  const desired = typeof desiredModel === "string" ? desiredModel.trim() : "";
  if (!desired) return DEFAULT_GEMINI_WEB_MODEL;
  const normalized = desired.toLowerCase().replace(/[_\s]+/g, "-");

  // API model IDs do not establish Gemini's private web routing headers.
  if (
    normalized.startsWith("gemini-4-") ||
    ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"].includes(normalized)
  ) {
    throw new Error(
      `Gemini web HTTP routing is not verified for "${desired}". Use --engine api with this model, or the DOM mode picker for gemini-4-hydrogen/neon/carbon.`,
    );
  }

  switch (normalized) {
    case "gemini-3.1-pro":
    case "gemini-3-pro":
    case "gemini-3.0-pro":
      return "gemini-3.1-pro";
    case "gemini-3.5-flash":
      return "gemini-3.5-flash";
    case "gemini-3.1-flash-lite":
    case "gemini-3.1-flashlite":
      return "gemini-3.1-flash-lite";
    case "gemini-3-deep-think":
    case "gemini-3-pro-deep-think":
    case "gemini-3-pro-deepthink":
    case "gemini-3.1-pro-deep-think":
      return "gemini-3-pro-deep-think";
    case "gemini-2.5-pro":
      return "gemini-3.1-pro";
    case "gemini-2.5-flash":
      return "gemini-3.1-flash-lite";
    default:
      if (options.allowFallback === false) {
        throw new Error(
          `Unsupported Gemini web model "${desired}"; fallback is disabled (DOM transport or --no-gemini-fallback).`,
        );
      }
      if (normalized.startsWith("gemini-") || normalized.includes("gemini")) {
        log?.(
          `[gemini-web] Unsupported Gemini web model "${desired}". Falling back to ${DEFAULT_GEMINI_WEB_MODEL}.`,
        );
      }
      return DEFAULT_GEMINI_WEB_MODEL;
  }
}
