import { describe, expect, it, vi } from "vitest";
import { geminiThinkingDomProvider } from "../../src/browser/providers/geminiThinkingDomProvider.js";

class FakeNode {
  clicked = 0;
  attributes: Record<string, string> = {};
  constructor(
    public textContent: string,
    private readonly onClick: () => void = () => {},
  ) {}
  visible = true;
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  hasAttribute(name: string) {
    return name in this.attributes;
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  focus() {}
  click() {
    this.clicked += 1;
    this.onClick();
  }
}

function run<T>(document: unknown, expression: string): T {
  return new Function("document", "HTMLElement", `return ${expression}`)(document, FakeNode) as T;
}

function appPage(
  menuLabels: string[],
  options: { chipAppears?: boolean; appearsAfterPolls?: number } = {},
) {
  const editor = new FakeNode("");
  let menuOpen = false;
  let polls = 0;
  // Rows of the closed "Upload & tools" menu stay in the DOM, hidden.
  const hiddenRows = ["Upload files", "Add from Drive"].map((label) => {
    const node = new FakeNode(label);
    node.visible = false;
    return node;
  });
  const items = menuLabels.map(
    (label) =>
      new FakeNode(label, () => {
        if (options.chipAppears !== false) {
          editor.textContent = editor.textContent.replace(/@\S+$/, `\uFEFF${label}\uFEFF`);
        }
        menuOpen = false;
      }),
  );
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector: string) => {
      if (selector !== '[role="menuitem"]') return [];
      polls += 1;
      const suggestionsShown = menuOpen && polls > (options.appearsAfterPolls ?? 0);
      return [...hiddenRows, ...(suggestionsShown ? items : [])];
    },
  };
  const inserted: string[] = [];
  // Like the real page: only key events open the @mention menu, insertText does not.
  const insertText = vi.fn(async (text: string) => {
    inserted.push(text);
    editor.textContent += text;
  });
  const typeKeys = vi.fn(async (text: string) => {
    inserted.push(`keys:${text}`);
    editor.textContent += text;
    if (text.startsWith("@")) menuOpen = true;
  });
  const ctx = {
    prompt: "list my files",
    delay: async () => {},
    insertText,
    typeKeys,
    state: { apps: ["Computer MCP"] } as Record<string, unknown>,
    evaluate: async <T>(expression: string) => run<T>(document, expression),
  };
  return { ctx, editor, items, inserted };
}

describe("Gemini app mentions", () => {
  it("inserts the app chip before the prompt", async () => {
    const { ctx, editor, items, inserted } = appPage(["Computer MCP", "Google Drive"]);
    await geminiThinkingDomProvider.typePrompt(ctx);
    expect(inserted).toEqual(["keys:@Computer", " list my files"]);
    expect(items[0]?.clicked).toBe(1);
    expect(items[1]?.clicked).toBe(0);
    expect(editor.textContent).toBe("\uFEFFComputer MCP\uFEFF list my files");
  });

  it("waits for the suggestion that appears after typing and ignores hidden rows", async () => {
    const { ctx, items, inserted } = appPage(["extensionComputer MCP"], { appearsAfterPolls: 4 });
    (items[0] as FakeNode & { innerText?: string }).innerText = "extension\nComputer MCP";
    await geminiThinkingDomProvider.typePrompt(ctx);
    expect(items[0]?.clicked).toBe(1);
    expect(inserted).toEqual(["keys:@Computer", " list my files"]);
  });

  it("lists only visible rows when the app never appears", async () => {
    const { ctx } = appPage([], {});
    await expect(geminiThinkingDomProvider.typePrompt(ctx)).rejects.toThrow(
      /missing after 10 s; visible: none; editor: "@Computer"/,
    );
  });

  it("refuses an interfered mention before clicking a suggestion", async () => {
    const { ctx, editor, items } = appPage(["Computer MCP"]);
    const typeKeys = ctx.typeKeys;
    ctx.typeKeys = vi.fn(async (text: string) => {
      await typeKeys(text);
      editor.textContent += "unexpected";
    });
    await expect(geminiThinkingDomProvider.typePrompt(ctx)).rejects.toThrow(
      "Gemini prompt changed",
    );
    expect(items[0]?.clicked).toBe(0);
  });

  it("refuses when the menu does not offer exactly the app name", async () => {
    const { ctx, items, inserted } = appPage(["Computer MCP Beta"]);
    await expect(geminiThinkingDomProvider.typePrompt(ctx)).rejects.toThrow(
      'does not offer exactly "Computer MCP"',
    );
    expect(items[0]?.clicked).toBe(0);
    expect(inserted).toEqual(["keys:@Computer"]);
  });

  it("refuses when the chip does not appear", async () => {
    const { ctx, inserted } = appPage(["Computer MCP"], { chipAppears: false });
    await expect(geminiThinkingDomProvider.typePrompt(ctx)).rejects.toThrow(
      'Gemini app "Computer MCP" did not appear as a chip',
    );
    expect(inserted).toEqual(["keys:@Computer"]);
  });
});

function consentPage(
  rounds: number,
  opts: { gapPolls?: number; reuseButtons?: boolean; stuck?: boolean } = {},
) {
  let remaining = rounds;
  let gap = 0;
  let buttons: FakeNode[] = [];
  const clicks: string[] = [];
  const turn = {
    content: "",
    get textContent() {
      return `${remaining > 0 ? "Consenti a Gemini di usare call tool? " : ""}${this.content}`;
    },
    querySelectorAll: (selector: string) => (selector === "button" ? buttons : []),
    // The footer reads "complete" even while a consent card is the only content.
    querySelector: (selector: string) =>
      selector.includes("response-footer")
        ? {}
        : selector.includes("message-content")
          ? { textContent: turn.textContent }
          : null,
  };
  const showConsent = () => {
    if (opts.reuseButtons && reused) {
      buttons = reused;
      return;
    }
    buttons = ["Non consentire", "Consenti una volta", "Consenti sempre"].map(
      (label) =>
        new FakeNode(label, () => {
          clicks.push(label);
          remaining -= 1;
          if (opts.stuck) {
            buttons = [];
            remaining = Number.POSITIVE_INFINITY;
          } else if (remaining > 0 && opts.gapPolls) {
            buttons = [];
            gap = opts.gapPolls;
          } else if (remaining > 0) showConsent();
          else {
            buttons = [];
            turn.content = "final answer";
          }
        }),
    );
  };
  let reused: FakeNode[] | undefined;
  showConsent();
  reused = buttons;
  const document = {
    querySelectorAll: (selector: string) => (selector.includes("model-response") ? [turn] : []),
  };
  return {
    clicks,
    ctx: (consent?: "never" | "once") => ({
      prompt: "p",
      delay: async () => {
        if (gap > 0 && --gap === 0) showConsent();
      },
      state: { appConsent: consent, timeoutMs: 600_000 } as Record<string, unknown>,
      evaluate: async <T>(expression: string) => run<T>(document, expression),
    }),
  };
}

describe("Gemini app mentions without key events", () => {
  it("refuses when only insertText is available", async () => {
    const { ctx } = appPage(["Computer MCP"]);
    await expect(
      geminiThinkingDomProvider.typePrompt({ ...ctx, typeKeys: undefined }),
    ).rejects.toThrow("need trusted keyboard input");
  });
});

describe("Gemini app tool consent", () => {
  it("clicks only Allow once for each request and counts approvals", async () => {
    const page = consentPage(2);
    const ctx = page.ctx("once");
    await expect(geminiThinkingDomProvider.waitForResponse(ctx)).resolves.toEqual({
      text: "final answer",
    });
    expect(page.clicks).toEqual(["Consenti una volta", "Consenti una volta"]);
    expect(ctx.state.appConsentApprovals).toBe(2);
  });

  it("keeps waiting while only the consent card text is on the page between two requests", async () => {
    const page = consentPage(3, { gapPolls: 2 });
    const ctx = page.ctx("once");
    await expect(geminiThinkingDomProvider.waitForResponse(ctx)).resolves.toEqual({
      text: "final answer",
    });
    expect(page.clicks).toEqual(["Consenti una volta", "Consenti una volta", "Consenti una volta"]);
  });

  it("clicks again when Gemini reuses the already-clicked buttons for the next request", async () => {
    const page = consentPage(3, { reuseButtons: true });
    const ctx = page.ctx("once");
    await expect(geminiThinkingDomProvider.waitForResponse(ctx)).resolves.toEqual({
      text: "final answer",
    });
    expect(page.clicks.length).toBe(3);
  });

  it("fails with a clear error instead of saving the consent card as the answer", async () => {
    const page = consentPage(1, { stuck: true });
    await expect(geminiThinkingDomProvider.waitForResponse(page.ctx("once"))).rejects.toThrow(
      /only a tool consent card/,
    );
  });

  it("stops without clicking when consent is never", async () => {
    const page = consentPage(1);
    await expect(geminiThinkingDomProvider.waitForResponse(page.ctx())).rejects.toThrow(
      'tool consent required ("Consenti a Gemini di usare call tool?")',
    );
    expect(page.clicks).toEqual([]);
  });
});
