import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CLAUDE_COMPOSER_SELECTOR,
  GROK_COMPOSER_SELECTOR,
  assertProviderWebInputSupport,
  resolveProviderWebTarget,
} from "../../src/provider-web/executor.js";
import { FakeDocument, FakeElement } from "../browser/domFixture.js";

describe("resolveProviderWebTarget", () => {
  test.each([
    [{ "data-query-bar-editor": "", role: "textbox", "aria-label": "Messaggia Grok" }],
    [{ role: "textbox", "aria-multiline": "true" }],
    [{ role: "combobox", "aria-label": "Chiedi a Grok qualsiasi cosa" }],
  ])("finds the Grok editor (%j)", (attributes) => {
    const document = new FakeDocument([
      new FakeElement("div", { contenteditable: "true", ...attributes }),
    ]);
    expect(document.querySelector(GROK_COMPOSER_SELECTOR)).not.toBeNull();
  });

  test("finds the Italian Claude editor by its stable test id", () => {
    const document = new FakeDocument([
      new FakeElement("div", {
        contenteditable: "true",
        role: "textbox",
        "data-testid": "chat-input",
        "aria-label": "Scrivi il tuo prompt per Claude",
      }),
    ]);
    expect(document.querySelector(CLAUDE_COMPOSER_SELECTOR)).not.toBeNull();
  });

  test.each([
    ["claude-sonnet-5-5", "claude", "Sonnet 5.5"],
    ["claude-opus-5-5", "claude", "Opus 5.5"],
    ["claude-haiku-5-5", "claude", "Haiku 5.5"],
    ["claude-fable-5-2", "claude", "Fable 5.2"],
    ["grok-4.1", "grok", "Veloce"],
  ])("maps %s to %s / %s", (model, provider, label) => {
    expect(resolveProviderWebTarget(model)).toMatchObject({ provider, label });
  });

  test("refuses paid Fable before opening any browser", async () => {
    const { createProviderWebExecutor } = await import("../../src/provider-web/executor.js");
    await expect(
      createProviderWebExecutor()({
        prompt: "hi",
        config: { desiredModel: "claude-fable-5-2", remoteChrome: { host: "127.0.0.1", port: 1 } },
      } as never),
    ).rejects.toThrow("requires paid usage credits on claude.ai");
  });

  test("rejects unsupported providers", () => {
    expect(() => resolveProviderWebTarget("llama")).toThrow(/Unsupported provider web model/);
  });

  test("rejects direct browser file uploads", () => {
    expect(() =>
      assertProviderWebInputSupport({
        attachments: [{ path: "/tmp/private.pdf", displayPath: "private.pdf" }],
      }),
    ).toThrow(/do not upload file attachments/);
  });

  test("ships puppeteer-core as a runtime dependency", () => {
    const packageJson = JSON.parse(
      readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(packageJson.dependencies?.["puppeteer-core"]).toBeTruthy();
    expect(packageJson.devDependencies?.["puppeteer-core"]).toBeUndefined();
  });
});
