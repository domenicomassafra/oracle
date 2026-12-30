import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeDocument, FakeElement } from "./domFixture.js";
import {
  DEAD_TURN_MS,
  advanceDeadTurnWatch,
  isAssistantTurnUiErrorText,
  isBareThoughtSummaryText,
  isMessageDeliveryTimeoutText,
  readAssistantSnapshot,
  waitForAssistantResponse,
} from "../../src/browser/actions/assistantResponse.js";
import type { ChromeClient } from "../../src/browser/types.js";

const node = (
  tag: string,
  attrs: Record<string, string> = {},
  children: FakeElement[] = [],
  text = "",
) => new FakeElement(tag, attrs, children, text);

// Stand-ins for the two dead pages seen on 16/12 (synthetic markup, same visible text).
function page(text: string, buttons: string[] = []) {
  const clicks: string[] = [];
  const markdown = node("div", { "data-markdown-text-style": "assistant-message" }, [], text);
  const kids = [markdown];
  for (const label of buttons) {
    const button = node("button", {}, [], label);
    (button as unknown as { dispatchEvent: (e: unknown) => void }).dispatchEvent = (e) => {
      if ((e as { type?: string }).type === "click") clicks.push(label);
    };
    kids.push(button);
  }
  const assistant = node(
    "div",
    {
      "data-content-search-unit-key": "hydrating:2:assistant",
      "data-chatgpt-search-message-ids": "m1 m1",
    },
    kids,
  );
  const turn = node("div", { "data-turn-key": "t1" }, [assistant]);
  return { document: new FakeDocument([node("main", {}, [turn])]), clicks };
}
function runtimeFor(document: FakeDocument) {
  const win: Record<string, unknown> = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  const Target = class {
    static [Symbol.hasInstance](value: unknown) {
      return value instanceof FakeElement;
    }
  };
  const Mouse = class {
    constructor(readonly type: string) {}
  };
  return {
    evaluate: async ({ expression }: { expression: string }) => ({
      result: {
        value: new Function(
          "document",
          "HTMLElement",
          "window",
          "location",
          "EventTarget",
          "MouseEvent",
          `return ${expression}`,
        )(
          document,
          FakeElement,
          win,
          { pathname: "/", origin: "https://chatgpt.com" },
          Target,
          Mouse,
        ),
      },
    }),
  } as unknown as ChromeClient["Runtime"];
}

describe("message delivery timeout (Italian UI)", () => {
  const text = "Il tempo per la consegna del messaggio è scaduto. Riprova.";
  test("is an error only with the Riprova control", () => {
    expect(isMessageDeliveryTimeoutText(text)).toBe(true);
    expect(isAssistantTurnUiErrorText(text, true)).toBe(true);
    expect(isAssistantTurnUiErrorText(text, false)).toBe(false);
    expect(isAssistantTurnUiErrorText(`Ecco: "${text}"`, true)).toBe(false);
  });
  test("clicks Riprova once, waits, then reports the explicit error", async () => {
    vi.useFakeTimers();
    const { document, clicks } = page(text, ["Riprova"]);
    const runtime = runtimeFor(document);
    expect(await readAssistantSnapshot(runtime)).toBeNull();
    expect(clicks).toEqual(["Riprova"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await readAssistantSnapshot(runtime)).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await readAssistantSnapshot(runtime)).toMatchObject({
      uiError: "temporary_unavailable",
    });
    expect(clicks).toEqual(["Riprova"]);
    vi.useRealTimers();
  });
  test("a normal answer is left alone", async () => {
    const { document, clicks } = page("Ecco la risposta.", ["Riprova"]);
    expect(await readAssistantSnapshot(runtimeFor(document))).toMatchObject({
      text: "Ecco la risposta.",
    });
    expect(clicks).toEqual([]);
  });
});

describe("dead turn watchdog", () => {
  test("recognizes the bare summary only", () => {
    for (const t of ["Elaborato per 6s", "Thought for 6s", "Elaborato per 1 min", "", "  "])
      expect(isBareThoughtSummaryText(t)).toBe(true);
    expect(
      isBareThoughtSummaryText("Elaborato per 6s. Ecco la risposta completa al tuo quesito."),
    ).toBe(false);
    expect(isBareThoughtSummaryText("Ecco la risposta.")).toBe(false);
  });
  test("is dead after 60 s without change, alive when the status changes or the Stop button shows", () => {
    let state = { since: 0, key: "" };
    const step = (now: number, key: string, alive = false) => {
      const r = advanceDeadTurnWatch(state, { now, bare: true, key, alive });
      state = r.state;
      return r.dead;
    };
    expect(step(0, "a")).toBe(false);
    expect(step(DEAD_TURN_MS - 1, "a")).toBe(false);
    expect(step(DEAD_TURN_MS, "a")).toBe(true);
    expect(step(DEAD_TURN_MS + 1, "b")).toBe(false); // status text changed: live Computer MCP
    expect(step(2 * DEAD_TURN_MS, "b", true)).toBe(false); // Stop visible
    expect(step(3 * DEAD_TURN_MS, "b", true)).toBe(false);
  });
});

describe("waitForAssistantResponse on a turn with only the summary", () => {
  afterEach(() => vi.useRealTimers());
  function runtimeWith(textAt: (elapsed: number) => string, started: number) {
    return {
      evaluate: vi
        .fn()
        .mockImplementation(async (params: { expression?: string; awaitPromise?: boolean }) => {
          const expression = String(params?.expression ?? "");
          if (params?.awaitPromise && expression.includes("MutationObserver"))
            return new Promise(() => {});
          const elapsed = Date.now() - started;
          if (expression.includes("MIN_TURN_INDEX"))
            return {
              result: {
                value: { text: textAt(elapsed), messageId: "m", turnId: "t", turnIndex: 2 },
              },
            };
          return { result: { value: false } };
        }),
      terminateExecution: vi.fn().mockResolvedValue(undefined),
    } as unknown as ChromeClient["Runtime"];
  }
  test("fails explicitly after about 60 s", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const promise = waitForAssistantResponse(
      runtimeWith(() => "Elaborato per 6s", started),
      300_000,
      () => {},
      2,
    );
    const assertion = expect(promise).rejects.toMatchObject({
      details: { stage: "assistant-turn-dead", code: "chatgpt-turn-dead" },
    });
    await vi.advanceTimersByTimeAsync(DEAD_TURN_MS + 5_000);
    await assertion;
  });
  test("keeps waiting while the status text keeps changing (Computer MCP)", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const promise = waitForAssistantResponse(
      runtimeWith((e) => `Elaborato per ${Math.floor(e / 5000)}s`, started),
      90_000,
      () => {},
      2,
    );
    const settled = vi.fn();
    promise.then(settled, settled);
    await vi.advanceTimersByTimeAsync(DEAD_TURN_MS + 10_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(promise).rejects.toThrow();
  });
});
