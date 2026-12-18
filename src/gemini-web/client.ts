import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fetchGeminiWebResource } from "./http.js";
import {
  buildGeminiWebModelHeader,
  FALLBACK_GEMINI_WEB_MODEL,
  getGeminiWebModelSelection,
  type GeminiWebModelId,
} from "./models.js";

export type { GeminiWebModelId } from "./models.js";

export interface GeminiWebRunInput {
  prompt: string;
  files?: string[];
  model: GeminiWebModelId;
  allowModelFallback?: boolean;
  cookieMap: Record<string, string>;
  /** Host-resolved Google account selector for this in-process Gemini web request. */
  authuser?: string | null;
  chatMetadata?: unknown;
  signal?: AbortSignal;
  /** Gemini tool id for request slot 49, e.g. GEMINI_VIDEO_TOOL. */
  tool?: number;
}

/** "Create video" (Veo) tool id the web UI sends in request slot 49. */
export const GEMINI_VIDEO_TOOL = 11;

export interface GeminiWebCandidateImage {
  url: string;
  title?: string;
  alt?: string;
  kind: "web" | "generated" | "raw";
}

export interface GeminiWebRunOutput {
  rawResponseText: string;
  text: string;
  thoughts: string | null;
  metadata: unknown;
  images: GeminiWebCandidateImage[];
  errorCode?: number;
  errorMessage?: string;
  /** Account-scoped path Gemini resolved for this run ("/u/N" or ""), for follow-up downloads. */
  accountPathPrefix?: string;
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

const MODEL_HEADER_NAME = "x-goog-ext-525001261-jspb";

const GEMINI_APP_URL = "https://gemini.google.com/app";
const GEMINI_STREAM_GENERATE_URL =
  "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
const GEMINI_BATCH_EXECUTE_URL = "https://gemini.google.com/_/BardChatUi/data/batchexecute";
const GEMINI_UPLOAD_URL = "https://content-push.googleapis.com/upload";
const GEMINI_UPLOAD_PUSH_ID = "feeds/mcudyrk2a4khkz";
const GEMINI_UPLOAD_MIME_TYPES: Record<string, string> = {
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".webp": "image/webp",
};

export function buildGeminiAppUrl(authuser?: string | null): string {
  const url = new URL(GEMINI_APP_URL);
  const selector = authuser?.trim();
  if (selector) url.searchParams.set("authuser", selector);
  return url.toString();
}

/** Resolve Google's account-scoped path after following the authuser redirect. */
export function resolveGeminiAccountPathPrefix(url: string, authuser?: string | null): string {
  const parsed = new URL(url);
  if (
    (parsed.origin === "https://www.google.com" || parsed.origin === "https://google.com") &&
    /^\/sorry(?:\/|$)/.test(parsed.pathname)
  ) {
    throw new Error(
      "Google blocked Gemini with an unusual traffic CAPTCHA. Open Gemini in the same Chrome profile, complete the CAPTCHA, then retry.",
    );
  }
  if (parsed.origin !== new URL(GEMINI_APP_URL).origin) {
    throw new Error("Gemini app navigation did not resolve on gemini.google.com.");
  }
  const pathname = parsed.pathname;
  const match = pathname.match(/^\/u\/(\d+)(?:\/|$)/);
  const prefix = match ? `/u/${match[1]}` : "";
  const selector = authuser?.trim();
  if (selector) {
    if (!prefix) {
      throw new Error("Gemini did not resolve the configured account selector.");
    }
    if (/^\d+$/.test(selector) && prefix !== `/u/${selector}`) {
      throw new Error("Gemini resolved a different account than the configured authuser selector.");
    }
  }
  return prefix;
}

function withGeminiAccountPathPrefix(url: string, accountPathPrefix: string): string {
  const parsed = new URL(url);
  parsed.pathname = `${accountPathPrefix}${parsed.pathname}`;
  return parsed.toString();
}

function geminiAppReferer(accountPathPrefix: string): string {
  return `https://gemini.google.com${accountPathPrefix}/app`;
}

/**
 * Resolve the MIME type Gemini should be told an upload carries.
 *
 * Gemini silently discards uploads it cannot type: the run still reports the file as
 * attached, but the model never receives it and answers as though nothing was sent.
 * Anything falling back to `application/octet-stream` is therefore invisible to the model.
 *
 * Only formats confirmed to work against the Gemini web upload endpoint are listed. The
 * endpoint also gates on the file extension, not just the declared type — an `.m4v` byte
 * for byte identical to a working `.mp4`, and declared `video/mp4`, is still dropped — so
 * entries here cannot be extrapolated from what the Gemini API documents.
 */
export function resolveGeminiUploadMimeType(filePath: string): string {
  return (
    GEMINI_UPLOAD_MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream"
  );
}

function getNestedValue<T>(value: unknown, pathParts: Array<string | number>, fallback: T): T {
  let current: unknown = value;
  for (const part of pathParts) {
    if (current == null) return fallback;
    if (typeof part === "number") {
      if (!Array.isArray(current)) return fallback;
      current = current[part];
    } else {
      if (typeof current !== "object") return fallback;
      current = (current as Record<string, unknown>)[part];
    }
  }
  return (current as T) ?? fallback;
}

function buildCookieHeader(cookieMap: Record<string, string>): string {
  return Object.entries(cookieMap)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

export async function fetchGeminiAccessToken(
  cookieMap: Record<string, string>,
  signal?: AbortSignal,
  authuser?: string | null,
): Promise<{ accessToken: string; accountPathPrefix: string }> {
  const cookieHeader = buildCookieHeader(cookieMap);
  const appUrl = buildGeminiAppUrl(authuser);
  const res = await fetchGeminiWebResource(appUrl, {
    redirect: "follow",
    signal,
    headers: {
      cookie: cookieHeader,
      "user-agent": USER_AGENT,
    },
  });
  const accountPathPrefix = resolveGeminiAccountPathPrefix(res.url || appUrl, authuser);
  const html = await res.text();

  const tokens = ["SNlM0e", "thykhd"] as const;
  for (const key of tokens) {
    const match = html.match(new RegExp(`"${key}":"(.*?)"`));
    if (match?.[1]) return { accessToken: match[1], accountPathPrefix };
  }
  throw new Error(
    "Unable to locate Gemini access token on gemini.google.com/app (missing SNlM0e/thykhd).",
  );
}

function trimGeminiJsonEnvelope(text: string): string {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Gemini response did not contain a JSON payload.");
  }
  return text.slice(start, end + 1);
}

function extractErrorCode(responseJson: unknown): number | undefined {
  const code = getNestedValue<number>(responseJson, [0, 5, 2, 0, 1, 0], -1);
  return typeof code === "number" && code >= 0 ? code : undefined;
}

function extractGgdlUrls(rawText: string): string[] {
  const matches = rawText.match(/https:\/\/lh3\.googleusercontent\.com\/gg-dl\/[^\s"']+/g) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of matches) {
    if (seen.has(match)) continue;
    seen.add(match);
    urls.push(match);
  }
  return urls;
}

function ensureFullSizeImageUrl(url: string): string {
  if (url.includes("=s2048")) return url;
  if (url.includes("=s")) return url;
  return `${url}=s2048`;
}

/** "/u/1" -> "1"; the default account ("" prefix) needs no selector. */
export function geminiAccountIndex(accountPathPrefix: string | null | undefined): string | null {
  return accountPathPrefix?.match(/^\/u\/(\d+)(?:\/|$)/)?.[1] ?? null;
}

/**
 * Pin a Google download hop to the resolved account. Without it, gg-dl / Veo redirects
 * resolve against the default account (/u/0) and answer 400 for a secondary account.
 */
function withGoogleAuthuser(
  url: string,
  init: Omit<RequestInit, "redirect">,
  accountIndex: string | null,
): { url: string; init: Omit<RequestInit, "redirect"> } {
  if (!accountIndex || !isGoogleHttpsUrl(url)) return { url, init };
  const parsed = new URL(url);
  if (!parsed.searchParams.has("authuser")) parsed.searchParams.set("authuser", accountIndex);
  const headers = { ...(init.headers as Record<string, string>), "x-goog-authuser": accountIndex };
  return { url: parsed.toString(), init: { ...init, headers } };
}

async function fetchWithCookiePreservingRedirects(
  url: string,
  init: Omit<RequestInit, "redirect">,
  signal?: AbortSignal,
  maxRedirects = 10,
  isAllowedUrl: (url: string) => boolean = () => true,
  accountIndex: string | null = null,
): Promise<Response> {
  let current = url;
  for (let i = 0; i <= maxRedirects; i += 1) {
    if (!isAllowedUrl(current)) {
      throw new Error(`Refusing to send Gemini cookies to ${new URL(current).hostname}.`);
    }
    const hop = withGoogleAuthuser(current, init, accountIndex);
    current = hop.url;
    const res = await fetchGeminiWebResource(current, { ...hop.init, redirect: "manual", signal });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects while downloading image (>${maxRedirects}).`);
}

async function downloadGeminiImage(
  url: string,
  cookieMap: Record<string, string>,
  outputPath: string,
  signal?: AbortSignal,
  accountPathPrefix?: string,
): Promise<string> {
  const cookieHeader = buildCookieHeader(cookieMap);
  const res = await fetchWithCookiePreservingRedirects(
    ensureFullSizeImageUrl(url),
    {
      headers: {
        cookie: cookieHeader,
        "user-agent": USER_AGENT,
      },
    },
    signal,
    10,
    undefined,
    geminiAccountIndex(accountPathPrefix),
  );
  if (!res.ok) {
    throw new Error(`Failed to download image: ${res.status} ${res.statusText} (${res.url})`);
  }

  const data = new Uint8Array(await res.arrayBuffer());
  // Gemini serves JPEG even for a .png request; name the file after its real bytes.
  const finalPath = withDetectedImageExtension(outputPath, data);
  await mkdir(path.dirname(finalPath), { recursive: true });
  await writeFile(finalPath, data);
  return finalPath;
}

function withDetectedImageExtension(outputPath: string, data: Uint8Array): string {
  const ext = path.extname(outputPath).toLowerCase();
  let real: string | null = null;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) real = ".png";
  else if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) real = ".jpg";
  else if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) real = ".gif";
  else if (new TextDecoder().decode(data.subarray(0, 4)) === "RIFF") real = ".webp";
  if (!real || ext === real || (real === ".jpg" && ext === ".jpeg")) return outputPath;
  return outputPath.slice(0, outputPath.length - ext.length) + real;
}

async function uploadGeminiFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ id: string; name: string; mimeType: string }> {
  const absPath = path.resolve(process.cwd(), filePath);
  const data = await readFile(absPath);
  const fileName = path.basename(absPath);
  const mimeType = resolveGeminiUploadMimeType(absPath);

  const form = new FormData();
  form.append("file", new Blob([data], { type: mimeType }), fileName);

  const res = await fetchGeminiWebResource(GEMINI_UPLOAD_URL, {
    method: "POST",
    redirect: "follow",
    signal,
    headers: {
      "push-id": GEMINI_UPLOAD_PUSH_ID,
      "user-agent": USER_AGENT,
    },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`File upload failed: ${res.status} ${res.statusText} (${text.slice(0, 200)})`);
  }
  return { id: text, name: fileName, mimeType };
}

function buildGeminiFReqPayload(
  prompt: string,
  uploaded: Array<{ id: string; name: string; mimeType: string }>,
  chatMetadata: unknown,
  model: GeminiWebModelId,
  requestId: string,
  tool?: number,
): string {
  const request: unknown[] = Array(97).fill(null);
  request[0] = [
    prompt,
    0,
    null,
    uploaded.map((file) => [[file.id, 1, null, file.mimeType], file.name]),
    null,
    null,
    0,
  ];
  request[1] = ["en"];
  request[2] = chatMetadata ?? ["", "", "", null, null, null, null, null, null, ""];
  request[6] = [1];
  request[7] = 1;
  request[10] = 1;
  request[11] = 0;
  request[17] = [[0]];
  request[18] = 0;
  request[27] = 1;
  request[30] = [4];
  request[41] = [1];
  if (tool !== undefined) request[49] = tool;
  request[53] = 0;
  request[59] = requestId;
  request[61] = [];
  request[68] = 2;
  const selection = getGeminiWebModelSelection(model);
  request[79] = selection.modelCode;
  request[80] = selection.thinkingCode;
  request[91] = 0;
  request[96] = chatMetadata == null ? 1 : 0;
  return JSON.stringify([null, JSON.stringify(request)]);
}

export function parseGeminiStreamGenerateResponse(rawText: string): {
  metadata: unknown;
  text: string;
  thoughts: string | null;
  images: GeminiWebCandidateImage[];
  errorCode?: number;
} {
  const responseJson = JSON.parse(trimGeminiJsonEnvelope(rawText)) as unknown;
  const errorCode = extractErrorCode(responseJson);

  const parts = Array.isArray(responseJson) ? responseJson : [];
  let bodyIndex = 0;
  let body: unknown = null;
  for (let i = 0; i < parts.length; i += 1) {
    const partBody = getNestedValue<string | null>(parts[i], [2], null);
    if (!partBody) continue;
    try {
      const parsed = JSON.parse(partBody) as unknown;
      const candidateList = getNestedValue<unknown[]>(parsed, [4], []);
      if (Array.isArray(candidateList) && candidateList.length > 0) {
        const candidateText = getNestedValue<unknown>(candidateList[0], [1, 0], "");
        const hasText = typeof candidateText === "string" && candidateText.length > 0;
        if (body === null) {
          bodyIndex = i;
          body = parsed;
        } else if (hasText) {
          body = parsed;
        }
      }
    } catch {
      // ignore
    }
  }

  const candidateList = getNestedValue<unknown[]>(body, [4], []);
  const firstCandidate = candidateList[0];
  const textRaw = getNestedValue<string>(firstCandidate, [1, 0], "");
  const cardContent = /^http:\/\/googleusercontent\.com\/card_content\/\d+/.test(textRaw);
  const text = cardContent
    ? (getNestedValue<string | null>(firstCandidate, [22, 0], null) ?? textRaw)
    : textRaw;
  const thoughts = getNestedValue<string | null>(firstCandidate, [37, 0, 0], null);
  const metadata = getNestedValue<unknown>(body, [1], []);

  const images: GeminiWebCandidateImage[] = [];

  const webImages = getNestedValue<unknown[]>(firstCandidate, [12, 1], []);
  for (const webImage of webImages) {
    const url = getNestedValue<string | null>(webImage, [0, 0, 0], null);
    if (!url) continue;
    images.push({
      kind: "web",
      url,
      title: getNestedValue<string | undefined>(webImage, [7, 0], undefined),
      alt: getNestedValue<string | undefined>(webImage, [0, 4], undefined),
    });
  }

  const hasGenerated = Boolean(getNestedValue<unknown>(firstCandidate, [12, 7, 0], null));
  if (hasGenerated) {
    let imgBody: unknown = null;
    for (let i = bodyIndex; i < parts.length; i += 1) {
      const partBody = getNestedValue<string | null>(parts[i], [2], null);
      if (!partBody) continue;
      try {
        const parsed = JSON.parse(partBody) as unknown;
        const candidateImages = getNestedValue<unknown | null>(parsed, [4, 0, 12, 7, 0], null);
        if (candidateImages != null) {
          imgBody = parsed;
          break;
        }
      } catch {
        // ignore
      }
    }

    const imgCandidate = getNestedValue<unknown>(imgBody ?? body, [4, 0], null);

    const generated = getNestedValue<unknown[]>(imgCandidate, [12, 7, 0], []);
    for (const genImage of generated) {
      const url = getNestedValue<string | null>(genImage, [0, 3, 3], null);
      if (!url) continue;
      images.push({
        kind: "generated",
        url,
        title: "[Generated Image]",
        alt: "",
      });
    }
  }

  return { metadata, text, thoughts, images, errorCode };
}

/** Chat id ("c_...") from any StreamGenerate frame; a queued Veo run has no candidate text. */
export function extractGeminiChatId(rawText: string): string | undefined {
  let parts: unknown[] = [];
  try {
    const parsed = JSON.parse(trimGeminiJsonEnvelope(rawText)) as unknown;
    if (Array.isArray(parsed)) parts = parsed;
  } catch {
    return undefined;
  }
  for (const part of parts) {
    const body = getNestedValue<string | null>(part, [2], null);
    if (!body) continue;
    try {
      const cid = getNestedValue<unknown>(JSON.parse(body), [1, 0], null);
      if (typeof cid === "string" && cid.startsWith("c_")) return cid;
    } catch {
      // ignore non-JSON frames
    }
  }
  return undefined;
}

export function isGeminiModelUnavailable(errorCode: number | undefined): boolean {
  return errorCode === 1052;
}

export async function runGeminiWebOnce(input: GeminiWebRunInput): Promise<GeminiWebRunOutput> {
  const cookieHeader = buildCookieHeader(input.cookieMap);
  const { accessToken: at, accountPathPrefix } = await fetchGeminiAccessToken(
    input.cookieMap,
    input.signal,
    input.authuser,
  );

  const uploaded: Array<{ id: string; name: string; mimeType: string }> = [];
  for (const file of input.files ?? []) {
    if (input.signal?.aborted) {
      throw new Error("Gemini web run aborted before upload.");
    }
    uploaded.push(await uploadGeminiFile(file, input.signal));
  }

  const requestId = randomUUID().toUpperCase();
  const fReq = buildGeminiFReqPayload(
    input.prompt,
    uploaded,
    input.chatMetadata ?? null,
    input.model,
    requestId,
    input.tool,
  );
  const params = new URLSearchParams();
  params.set("at", at);
  params.set("f.req", fReq);

  const res = await fetchGeminiWebResource(
    withGeminiAccountPathPrefix(GEMINI_STREAM_GENERATE_URL, accountPathPrefix),
    {
      method: "POST",
      redirect: "follow",
      signal: input.signal,
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=utf-8",
        origin: "https://gemini.google.com",
        referer: geminiAppReferer(accountPathPrefix),
        "x-same-domain": "1",
        "user-agent": USER_AGENT,
        cookie: cookieHeader,
        [MODEL_HEADER_NAME]: buildGeminiWebModelHeader(input.model),
        "x-goog-ext-73010989-jspb": "[0]",
        "x-goog-ext-73010990-jspb": "[0]",
        "x-goog-ext-525005358-jspb": JSON.stringify([requestId, 1]),
      },
      body: params.toString(),
    },
  );

  const rawResponseText = await res.text();
  if (!res.ok) {
    return {
      rawResponseText,
      accountPathPrefix,
      text: "",
      thoughts: null,
      metadata: input.chatMetadata ?? null,
      images: [],
      errorMessage: `Gemini request failed: ${res.status} ${res.statusText}`,
    };
  }

  try {
    const parsed = parseGeminiStreamGenerateResponse(rawResponseText);
    return {
      rawResponseText,
      accountPathPrefix,
      text: parsed.text ?? "",
      thoughts: parsed.thoughts,
      metadata: parsed.metadata,
      images: parsed.images,
      errorCode: parsed.errorCode,
    };
  } catch (error) {
    let responseJson: unknown = null;
    try {
      responseJson = JSON.parse(trimGeminiJsonEnvelope(rawResponseText)) as unknown;
    } catch {
      responseJson = null;
    }
    const errorCode = extractErrorCode(responseJson);

    return {
      rawResponseText,
      accountPathPrefix,
      text: "",
      thoughts: null,
      metadata: input.chatMetadata ?? null,
      images: [],
      errorCode: typeof errorCode === "number" ? errorCode : undefined,
      errorMessage: error instanceof Error ? error.message : String(error ?? ""),
    };
  }
}

export async function runGeminiWebWithFallback(
  input: Omit<GeminiWebRunInput, "model"> & { model: GeminiWebModelId },
): Promise<GeminiWebRunOutput & { effectiveModel: GeminiWebModelId }> {
  const attempt = await runGeminiWebOnce(input);
  if (isGeminiModelUnavailable(attempt.errorCode) && input.model !== FALLBACK_GEMINI_WEB_MODEL) {
    if (input.allowModelFallback === false) {
      throw new Error(
        `Requested Gemini web model ${input.model} is unavailable and model fallback is disabled.`,
      );
    }
    const fallback = await runGeminiWebOnce({ ...input, model: FALLBACK_GEMINI_WEB_MODEL });
    return {
      ...assertGeminiWebRunSucceeded(fallback),
      effectiveModel: FALLBACK_GEMINI_WEB_MODEL,
    };
  }
  return { ...assertGeminiWebRunSucceeded(attempt), effectiveModel: input.model };
}

function assertGeminiWebRunSucceeded(output: GeminiWebRunOutput): GeminiWebRunOutput {
  if (output.errorCode !== undefined) {
    throw new Error(`Gemini web request failed with error code ${output.errorCode}.`);
  }
  if (output.errorMessage) {
    throw new Error(`Gemini web request failed: ${output.errorMessage}`);
  }
  if (
    !output.text.trim() &&
    output.images.length === 0 &&
    extractGgdlUrls(output.rawResponseText).length === 0
  ) {
    throw new Error("Gemini web request ended without a response.");
  }
  return output;
}

export async function saveFirstGeminiImageFromOutput(
  output: GeminiWebRunOutput,
  cookieMap: Record<string, string>,
  outputPath: string,
  signal?: AbortSignal,
): Promise<{ saved: boolean; imageCount: number; path?: string }> {
  const generatedOrWeb = output.images.find((img) => img.kind === "generated") ?? output.images[0];
  if (generatedOrWeb?.url) {
    const saved = await downloadGeminiImage(
      generatedOrWeb.url,
      cookieMap,
      outputPath,
      signal,
      output.accountPathPrefix,
    );
    return { saved: true, imageCount: output.images.length, path: saved };
  }

  const ggdl = extractGgdlUrls(output.rawResponseText);
  if (ggdl[0]) {
    const saved = await downloadGeminiImage(
      ggdl[0],
      cookieMap,
      outputPath,
      signal,
      output.accountPathPrefix,
    );
    return { saved: true, imageCount: ggdl.length, path: saved };
  }

  return { saved: false, imageCount: 0 };
}

function parseBatchExecuteEntry(rawText: string, rpcId: string): unknown {
  for (const line of rawText.split("\n")) {
    if (!line.startsWith("[")) continue;
    try {
      for (const entry of JSON.parse(line) as unknown[]) {
        if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || entry[1] !== rpcId) continue;
        return typeof entry[2] === "string" ? (JSON.parse(entry[2]) as unknown) : null;
      }
    } catch {
      // not a JSON chunk line
    }
  }
  return null;
}

/**
 * Reads the latest turn of a chat-history response (batchexecute `hNvQHb`).
 * status 1 = still working, 2 = finished. The Veo video sits in the candidate's
 * rich content field 59 (index 59, or key "60" of the trailing sparse object) at
 * [0,0,0,0,7] = [thumbnail, mp4, thumbnail].
 */
export function parseGeminiChatVideoState(rawText: string): {
  status?: number;
  text: string;
  videoUrl?: string;
} {
  const data = parseBatchExecuteEntry(rawText, "hNvQHb");
  const candidate = getNestedValue<unknown>(data, [0, 0, 3, 0, 0], null);
  const status = getNestedValue<number | undefined>(candidate, [8, 0], undefined);
  const text = getNestedValue<string>(candidate, [1, 0], "");
  const rich = getNestedValue<unknown[]>(candidate, [12], []);
  const trailing = Array.isArray(rich) ? rich[rich.length - 1] : null;
  const videoField =
    (Array.isArray(rich) ? rich[59] : undefined) ??
    (trailing && typeof trailing === "object" && !Array.isArray(trailing)
      ? (trailing as Record<string, unknown>)["60"]
      : undefined);
  const videoUrl = getNestedValue<string | undefined>(videoField, [0, 0, 0, 0, 7, 1], undefined);
  return { status, text, videoUrl: typeof videoUrl === "string" ? videoUrl : undefined };
}

async function readGeminiChatLatestTurn(
  cid: string,
  at: string,
  cookieMap: Record<string, string>,
  accountPathPrefix: string,
  signal?: AbortSignal,
): Promise<string> {
  const params = new URLSearchParams({
    rpcids: "hNvQHb",
    "source-path": `${accountPathPrefix}/app/${cid.replace(/^c_/, "")}`,
    hl: "en",
    rt: "c",
  });
  const payload = JSON.stringify([cid, 10, null, 1, [1], [4], null, 1]);
  const body = new URLSearchParams({
    at,
    "f.req": JSON.stringify([[["hNvQHb", payload, null, "generic"]]]),
  });
  const res = await fetchGeminiWebResource(
    `${withGeminiAccountPathPrefix(GEMINI_BATCH_EXECUTE_URL, accountPathPrefix)}?${params}`,
    {
      method: "POST",
      redirect: "follow",
      signal,
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=utf-8",
        origin: "https://gemini.google.com",
        referer: geminiAppReferer(accountPathPrefix),
        "x-same-domain": "1",
        "user-agent": USER_AGENT,
        cookie: buildCookieHeader(cookieMap),
      },
      body: body.toString(),
    },
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`Gemini chat read failed: ${res.status} ${res.statusText}`);
  return text;
}

/**
 * Veo runs asynchronously: StreamGenerate only answers "I'm generating your video",
 * the mp4 is attached to the same turn later. Poll the chat until it appears; the
 * caller's signal bounds the wait.
 */
export async function waitForGeminiVideoUrl(input: {
  cid: string;
  cookieMap: Record<string, string>;
  authuser?: string | null;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  log?: (message: string) => void;
}): Promise<string> {
  const { accessToken: at, accountPathPrefix } = await fetchGeminiAccessToken(
    input.cookieMap,
    input.signal,
    input.authuser,
  );
  let lastText = "";
  for (;;) {
    input.signal?.throwIfAborted();
    const state = parseGeminiChatVideoState(
      await readGeminiChatLatestTurn(
        input.cid,
        at,
        input.cookieMap,
        accountPathPrefix,
        input.signal,
      ),
    );
    if (state.videoUrl) return state.videoUrl;
    lastText = state.text || lastText;
    // A finished turn with no video and no "generating" notice is a refusal or an upsell.
    if (state.status === 2 && !/generating|check back/i.test(state.text)) {
      throw new Error(
        `Gemini web did not return a video. Response text:\n${lastText || "(empty)"}`,
      );
    }
    input.log?.(`[gemini-web] Waiting for video (status ${state.status ?? "?"})...`);
    await sleep(input.pollIntervalMs ?? 10_000, undefined, { signal: input.signal });
  }
}

function isGoogleHttpsUrl(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" && /(^|\.)(google|googleusercontent)\.com$/.test(hostname);
}

export async function downloadGeminiVideo(
  url: string,
  cookieMap: Record<string, string>,
  outputPath: string,
  signal?: AbortSignal,
  retryDelayMs = 10_000,
  accountPathPrefix?: string,
): Promise<void> {
  for (;;) {
    // Cookies go only to Google hosts, on every hop; the URL comes from Gemini's response.
    const res = await fetchWithCookiePreservingRedirects(
      url,
      { headers: { cookie: buildCookieHeader(cookieMap), "user-agent": USER_AGENT } },
      signal,
      10,
      isGoogleHttpsUrl,
      geminiAccountIndex(accountPathPrefix),
    );
    // 206 means the file is still being rendered.
    if (res.status === 206) {
      await sleep(retryDelayMs, undefined, { signal });
      continue;
    }
    if (!res.ok) {
      throw new Error(`Failed to download video: ${res.status} ${res.statusText}`);
    }
    const type = res.headers.get("content-type") ?? "";
    if (!type.startsWith("video/")) {
      throw new Error(`Gemini video download returned ${type || "no content type"}, not a video.`);
    }
    const data = new Uint8Array(await res.arrayBuffer());
    // An MP4 starts with an "ftyp" box and carries a "moov" box; an empty or truncated body lacks them.
    if (
      new TextDecoder().decode(data.subarray(4, 8)) !== "ftyp" ||
      !Buffer.from(data).includes("moov")
    ) {
      throw new Error(`Gemini video download is not an MP4 (${data.length} bytes).`);
    }
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, data);
    return;
  }
}
