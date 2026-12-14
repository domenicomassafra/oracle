import { describe, it, expect, vi, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  downloadGeminiVideo,
  extractGeminiChatId,
  GEMINI_VIDEO_TOOL,
  parseGeminiChatVideoState,
  runGeminiWebOnce,
  waitForGeminiVideoUrl,
} from "../../src/gemini-web/client.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
// Real hNvQHb chat-history responses from gemini.google.com (30 Nov 2026), ids and URLs anonymized.
const readFixture = (name: string) => readFile(path.join(fixtures, name), "utf8");
// Box layout of a real MP4: "ftyp" then "moov" (payloads trimmed).
const MP4_HEAD = new Uint8Array([
  0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76,
]);
const VIDEO_URL =
  "https://contribution.usercontent.google.com/download?c=FIXTURE&filename=video.mp4";

function chatResponse(status: number, text: string): string {
  const candidate: unknown[] = ["rc_x", [text]];
  candidate[8] = [status];
  return `)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", JSON.stringify([[[["c_x", "r_x"], null, null, [[candidate]]]]])]])}\n`;
}

function stubGemini(chatBodies: string[]) {
  const calls: Array<{ url: string; body?: string }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.startsWith("https://gemini.google.com/app")) {
      return new Response('{"SNlM0e":"token"}');
    }
    return new Response(chatBodies.shift() ?? chatBodies.at(-1) ?? "");
  });
  return calls;
}

describe("gemini-web video", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the mp4 URL from a finished Veo turn", async () => {
    const state = parseGeminiChatVideoState(await readFixture("video-chat-ready.txt"));
    expect(state.status).toBe(2);
    expect(state.videoUrl).toBe(VIDEO_URL);
  });

  it("reports a pending Veo turn without a video", async () => {
    const state = parseGeminiChatVideoState(await readFixture("video-chat-pending.txt"));
    expect(state.status).toBe(1);
    expect(state.videoUrl).toBeUndefined();
  });

  it("polls the chat until the video is attached", async () => {
    const calls = stubGemini([
      await readFixture("video-chat-pending.txt"),
      chatResponse(2, "I'm generating your video. Check back soon."),
      await readFixture("video-chat-ready.txt"),
    ]);
    const url = await waitForGeminiVideoUrl({
      cid: "c_x",
      cookieMap: { a: "b" },
      pollIntervalMs: 1,
    });
    expect(url).toBe(VIDEO_URL);
    const reads = calls.filter((call) => call.url.includes("rpcids=hNvQHb"));
    expect(reads).toHaveLength(3);
    expect(decodeURIComponent(reads[0]?.body ?? "")).toContain('\\"c_x\\",10');
  });

  it("prefixes the account-scoped video history RPC and referer", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://gemini.google.com/app?authuser=work%40example.com") {
        const response = new Response(JSON.stringify({ SNlM0e: "token" }));
        Object.defineProperty(response, "url", { value: "https://gemini.google.com/u/1/app" });
        return response;
      }
      if (url.startsWith("https://gemini.google.com/u/1/_/BardChatUi/data/batchexecute?")) {
        expect(new URL(url).searchParams.get("source-path")).toBe("/u/1/app/x");
        expect(new Headers(init?.headers).get("referer")).toBe("https://gemini.google.com/u/1/app");
        return new Response(await readFixture("video-chat-ready.txt"));
      }
      throw new Error("Unexpected fetch URL: " + url);
    });

    await expect(
      waitForGeminiVideoUrl({
        cid: "c_x",
        cookieMap: { a: "b" },
        authuser: "work@example.com",
        pollIntervalMs: 1,
      }),
    ).resolves.toBe(VIDEO_URL);
    expect(calls).toHaveLength(2);
  });

  it("fails when Gemini finishes the turn with no video (upsell or refusal)", async () => {
    stubGemini([chatResponse(2, "I can create that video if you upgrade your subscription.")]);
    await expect(
      waitForGeminiVideoUrl({ cid: "c_x", cookieMap: { a: "b" }, pollIntervalMs: 1 }),
    ).rejects.toThrow(/did not return a video[\s\S]*upgrade your subscription/);
  });

  it("stops waiting when the caller's signal aborts", async () => {
    stubGemini([await readFixture("video-chat-pending.txt")]);
    await expect(
      waitForGeminiVideoUrl({
        cid: "c_x",
        cookieMap: { a: "b" },
        pollIntervalMs: 60_000,
        signal: AbortSignal.timeout(50),
      }),
    ).rejects.toThrow();
  });

  it("retries a 206 download and saves the mp4", async () => {
    const responses = [
      new Response(null, { status: 206 }),
      new Response(MP4_HEAD, { headers: { "content-type": "video/mp4" } }),
    ];
    vi.stubGlobal("fetch", async () => responses.shift());
    const out = path.join(await mkdtemp(path.join(os.tmpdir(), "oracle-video-")), "v.mp4");
    await downloadGeminiVideo(VIDEO_URL, { a: "b" }, out, undefined, 1);
    expect(new Uint8Array(await readFile(out))).toEqual(MP4_HEAD);
  });

  it("pins every video download hop to the resolved account", async () => {
    const calls: Array<{ url: URL; authuser?: string }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ url: new URL(String(input)), authuser: headers?.["x-goog-authuser"] });
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://video-downloads.googleusercontent.com/final" },
        });
      }
      return new Response(MP4_HEAD, { headers: { "content-type": "video/mp4" } });
    });
    const out = path.join(await mkdtemp(path.join(os.tmpdir(), "oracle-video-")), "v.mp4");
    await downloadGeminiVideo(VIDEO_URL, { a: "b" }, out, undefined, 1, "/u/1");
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url.searchParams.get("authuser")).toBe("1");
      expect(call.authuser).toBe("1");
    }
    expect(calls[0]?.url.searchParams.get("c")).toBe("FIXTURE");
  });

  it("refuses an MP4 cut before its moov box", async () => {
    const truncated = MP4_HEAD.subarray(0, 12);
    vi.stubGlobal(
      "fetch",
      async () => new Response(truncated, { headers: { "content-type": "video/mp4" } }),
    );
    const out = path.join(await mkdtemp(path.join(os.tmpdir(), "oracle-video-")), "v.mp4");
    await expect(downloadGeminiVideo(VIDEO_URL, { a: "b" }, out)).rejects.toThrow("not an MP4");
  });

  it("refuses an empty or truncated video body", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(new Uint8Array(), { headers: { "content-type": "video/mp4" } }),
    );
    const out = path.join(await mkdtemp(path.join(os.tmpdir(), "oracle-video-")), "v.mp4");
    await expect(downloadGeminiVideo(VIDEO_URL, { a: "b" }, out)).rejects.toThrow("not an MP4");
  });

  it("refuses to send cookies to a non-Google video URL", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      downloadGeminiVideo("https://evil.example/video.mp4", { a: "b" }, "/tmp/never.mp4"),
    ).rejects.toThrow("Refusing");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not follow a redirect off Google with the cookies", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/x.mp4" },
      });
    });
    await expect(downloadGeminiVideo(VIDEO_URL, { a: "b" }, "/tmp/never.mp4")).rejects.toThrow(
      "Refusing",
    );
    expect(urls).toEqual([VIDEO_URL]);
  });

  it("refuses to save a non-video download as mp4", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response("<html>login</html>", { headers: { "content-type": "text/html" } }),
    );
    const out = path.join(await mkdtemp(path.join(os.tmpdir(), "oracle-video-")), "v.mp4");
    await expect(downloadGeminiVideo(VIDEO_URL, { a: "b" }, out)).rejects.toThrow("not a video");
  });

  it("finds the chat id of a queued Veo run that has no candidate text", () => {
    const frames = [
      ["wrb.fr", null, JSON.stringify([null, ["c_queued", "r_queued"]])],
      ["di", 120],
    ];
    expect(extractGeminiChatId(`)]}'\n\n${JSON.stringify(frames)}`)).toBe("c_queued");
    expect(extractGeminiChatId(")]}'\n\n[]")).toBeUndefined();
  });

  it("sends the Veo tool id in request slot 49", async () => {
    const calls = stubGemini([")]}'\n\n[]"]);
    await runGeminiWebOnce({
      prompt: "p",
      model: "gemini-3.1-pro",
      cookieMap: { a: "b" },
      tool: GEMINI_VIDEO_TOOL,
    });
    const stream = calls.find((call) => call.url.includes("StreamGenerate"));
    const fReq = new URLSearchParams(stream?.body ?? "").get("f.req") ?? "";
    const inner = JSON.parse(JSON.parse(fReq)[1]) as unknown[];
    expect(inner[49]).toBe(11);
  });
});
