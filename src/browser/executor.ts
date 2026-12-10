import type { RunOracleOptions } from "../oracle/types.js";
import type { BrowserRunOptions, BrowserRunResult } from "./types.js";
import { resolveBrowserProvider } from "./provider.js";

export type BrowserExecutor = (options: BrowserRunOptions) => Promise<BrowserRunResult>;

export type BrowserExecutorOptions = Pick<
  RunOracleOptions,
  | "model"
  | "youtube"
  | "generateImage"
  | "editImage"
  | "generateVideo"
  | "outputPath"
  | "aspectRatio"
  | "geminiShowThoughts"
  | "geminiAllowModelFallback"
  | "geminiBrowserMode"
>;

export async function resolveBrowserExecutor(
  options: BrowserExecutorOptions,
  remote?: { host: string; token?: string },
): Promise<BrowserExecutor> {
  const provider = resolveBrowserProvider(options.model);
  if (!provider) {
    throw new Error(
      `Unsupported browser model: ${options.model}. Use a GPT, Gemini, Claude, or Grok model.`,
    );
  }
  if (options.geminiBrowserMode && options.geminiBrowserMode !== "auto" && provider !== "gemini") {
    throw new Error("Explicit Gemini browser transport requires a Gemini model.");
  }
  if (remote) {
    if (options.geminiBrowserMode && options.geminiBrowserMode !== "auto") {
      throw new Error(
        "Explicit Gemini browser transport is supported with local Chrome only; omit --remote-host.",
      );
    }
    const { createRemoteBrowserExecutor } = await import("../remote/client.js");
    return createRemoteBrowserExecutor({ ...remote, runOptions: options });
  }
  if (provider === "gemini") {
    const { createGeminiWebExecutor } = await import("../gemini-web/index.js");
    return createGeminiWebExecutor({
      youtube: options.youtube,
      generateImage: options.generateImage,
      editImage: options.editImage,
      generateVideo: options.generateVideo,
      outputPath: options.outputPath,
      aspectRatio: options.aspectRatio,
      showThoughts: options.geminiShowThoughts,
      allowModelFallback: options.geminiAllowModelFallback,
      browserMode: options.geminiBrowserMode,
    });
  }
  if (provider === "claude" || provider === "grok") {
    const { createProviderWebExecutor } = await import("../provider-web/index.js");
    return createProviderWebExecutor();
  }
  return (await import("../browserMode.js")).runBrowserMode;
}
