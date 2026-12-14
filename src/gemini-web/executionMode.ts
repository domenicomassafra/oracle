import type { Gemini4WebModelId, GeminiWebModelId } from "./models.js";

export type GeminiExecutionMode = "dom" | "http";

export interface GeminiExecutionModeSelection {
  mode: GeminiExecutionMode;
  reasons: string[];
}

export interface GeminiExecutionModeInput {
  model: GeminiWebModelId | Gemini4WebModelId;
  browserMode?: "auto" | "http" | "dom";
  attachmentPaths: string[];
  generateImagePath?: string;
  editImagePath?: string;
  generateVideoPath?: string;
}

export function selectGeminiExecutionMode(
  input: GeminiExecutionModeInput,
): GeminiExecutionModeSelection {
  const reasons: string[] = [];
  // Gemini 4 tiers are reachable only through the web mode picker: never route them to HTTP.
  const isGemini4 = input.model.startsWith("gemini-4-");
  if (input.browserMode === "http") {
    if (isGemini4) {
      throw new Error(
        `${input.model} on Gemini web requires the DOM mode picker; HTTP routing is not verified. Use --gemini-browser-mode dom (or auto) or --engine api.`,
      );
    }
    return { mode: "http", reasons: ["explicit"] };
  }
  if (
    input.browserMode === "dom" &&
    !isGemini4 &&
    !["gemini-3.1-pro", "gemini-3-pro-deep-think"].includes(input.model)
  ) {
    throw new Error(
      "Gemini DOM mode supports only gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon, gemini-3.1-pro (Extended Thinking) and gemini-3-deep-think.",
    );
  }
  if (!isGemini4 && input.browserMode !== "dom" && input.model !== "gemini-3-pro-deep-think") {
    return { mode: "http", reasons: ["model"] };
  }

  if (input.attachmentPaths.length > 0) {
    reasons.push("attachments");
  }
  if (input.generateImagePath) {
    reasons.push("image-generation");
  }
  if (input.editImagePath) {
    reasons.push("image-edit");
  }
  if (input.generateVideoPath) {
    reasons.push("video-generation");
  }

  if (isGemini4 && reasons.length > 0) {
    throw new Error(
      `Gemini DOM mode is text-only and ${input.model} has no HTTP route; remove ${reasons.join(", ")} or use --engine api.`,
    );
  }
  if (input.browserMode === "dom" && reasons.length > 0) {
    throw new Error(
      `Gemini DOM mode is text-only; remove ${reasons.join(", ")} or explicitly select HTTP mode.`,
    );
  }
  return reasons.length === 0 ? { mode: "dom", reasons: [] } : { mode: "http", reasons };
}
