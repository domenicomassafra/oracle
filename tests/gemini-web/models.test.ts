import { describe, expect, it, vi } from "vitest";
import {
  buildGeminiWebModelHeader,
  DEFAULT_GEMINI_WEB_MODEL,
  FALLBACK_GEMINI_WEB_MODEL,
  resolveGemini4ThinkingLevel,
  resolveGemini4WebModel,
  resolveGeminiWebModel,
} from "../../src/gemini-web/models.js";

describe("Gemini web model mapping", () => {
  it.each([
    [
      "gemini-3.1-flash-lite",
      '[1,null,null,null,"1d44b34bcaa1c04d",null,null,1,[4,5,6,8],null,null,2,null,null,6,1,"client-proof"]',
    ],
    [
      "gemini-3.5-flash",
      '[1,null,null,null,"56fdd199312815e2",null,null,1,[4,5,6,8],null,null,2,null,null,1,1,"client-proof"]',
    ],
    [
      "gemini-3.1-pro",
      '[1,null,null,null,"e6fa609c3fa255c0",null,null,1,[4,5,6,8],null,null,2,null,null,3,1,"client-proof"]',
    ],
    [
      "gemini-3-pro-deep-think",
      '[1,null,null,null,"e051ce1aa80aa576",null,null,1,[4,5,6,8],null,null,2,null,null,5,2,"client-proof"]',
    ],
  ] as const)("builds the captured %s header", (model, expected) => {
    expect(buildGeminiWebModelHeader(model, "client-proof")).toBe(expected);
  });

  it("uses current defaults", () => {
    expect(DEFAULT_GEMINI_WEB_MODEL).toBe("gemini-3.1-pro");
    expect(FALLBACK_GEMINI_WEB_MODEL).toBe("gemini-3.1-flash-lite");
  });

  it.each([
    ["Gemini 3.1 Pro", "gemini-3.1-pro"],
    ["Gemini 3 Pro", "gemini-3.1-pro"],
    ["gemini-3.0-pro", "gemini-3.1-pro"],
    ["Gemini 3.5 Flash", "gemini-3.5-flash"],
    ["Gemini 3.1 Flash-Lite", "gemini-3.1-flash-lite"],
    ["gemini-2.5-pro", "gemini-3.1-pro"],
    ["gemini-2.5-flash", "gemini-3.1-flash-lite"],
    ["gemini-3-deep-think", "gemini-3-pro-deep-think"],
  ] as const)("resolves %s to %s", (input, expected) => {
    expect(resolveGeminiWebModel(input)).toBe(expected);
  });

  it("refuses unsupported Gemini names when fallback is disabled", () => {
    expect(() =>
      resolveGeminiWebModel("gemini-future", undefined, { allowFallback: false }),
    ).toThrow(/fallback is disabled/);
  });

  it("logs unsupported Gemini names and falls back to current Pro", () => {
    const log = vi.fn();

    expect(resolveGeminiWebModel("gemini-future", log)).toBe("gemini-3.1-pro");
    expect(log).toHaveBeenCalledWith(
      '[gemini-web] Unsupported Gemini web model "gemini-future". Falling back to gemini-3.1-pro.',
    );
  });
  it.each([
    ["gemini-4-hydrogen", "gemini-4-hydrogen"],
    ["Gemini 4 Neon", "gemini-4-neon"],
    ["gemini-4-carbon", "gemini-4-carbon"],
    ["gemini-4-argon", null],
    ["gemini-3.1-pro", null],
  ] as const)("resolves Gemini 4 web tier %s to %s", (input, expected) => {
    expect(resolveGemini4WebModel(input)).toBe(expected);
  });

  it("keeps rejecting Gemini 4 names on the HTTP resolver", () => {
    expect(() => resolveGeminiWebModel("gemini-4-neon")).toThrow(/HTTP routing is not verified/);
  });

  it.each([
    [undefined, "high"],
    ["light", "low"],
    ["standard", "medium"],
    ["extended", "high"],
    ["heavy", "high"],
  ] as const)("maps thinking time %s to Gemini 4 level %s", (input, expected) => {
    expect(resolveGemini4ThinkingLevel(input)).toBe(expected);
  });

  it("rejects thinking times Gemini 4 cannot express", () => {
    expect(() => resolveGemini4ThinkingLevel("pro")).toThrow(/thinking level supports/);
  });
});
