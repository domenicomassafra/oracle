import { describe, expect, it, test, vi, afterEach } from "vitest";
import {
  gemini4ButtonShowsTier,
  geminiThinkingDomProvider,
} from "../../src/browser/providers/geminiThinkingDomProvider.js";
import { runProviderSubmissionFlow } from "../../src/browser/providerDomFlow.js";

describe("geminiThinkingDomProvider timeouts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses inputTimeoutMs for UI readiness", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await expect(
      geminiThinkingDomProvider.waitForUi({
        prompt: "hello",
        evaluate: async <T>() => ({ ready: false, requiresLogin: false }) as T,
        delay: async (ms) => {
          now += ms;
        },
        state: { inputTimeoutMs: 2_000 },
      }),
    ).rejects.toThrow("Timed out waiting for Gemini UI prompt input to become ready.");
  });

  it("uses timeoutMs for response polling", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await expect(
      geminiThinkingDomProvider.waitForResponse({
        prompt: "hello",
        evaluate: async <T>() => JSON.stringify({ status: "generating" }) as T,
        delay: async (ms) => {
          now += ms;
        },
        state: { timeoutMs: 4_000 },
      }),
    ).rejects.toThrow("Deep Think timed out waiting for response (4 seconds).");
  });
});

// Synthetic DOM objects execute the production page expressions, including their selectors.
class ElementFixture {
  clicked = 0;
  textContent: string;
  constructor(
    text: string,
    readonly attributes: Record<string, string> = {},
    readonly visible = true,
  ) {
    this.textContent = text;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  hasAttribute(name: string) {
    return name in this.attributes;
  }
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  querySelectorAll() {
    return [];
  }
  click() {
    this.clicked++;
  }
}

async function selectFixture(
  mode: "deep-think" | "extended-thinking",
  items: ElementFixture[],
  active: ElementFixture[],
) {
  const tools = new ElementFixture("Tools");
  await geminiThinkingDomProvider.selectMode!({
    prompt: "synthetic prompt",
    delay: async () => {},
    state: { thinkingMode: mode },
    evaluate: async <T>(expression: string) =>
      new Function("document", "HTMLElement", `return ${expression}`)(
        {
          querySelector: () => tools,
          querySelectorAll: (selector: string) =>
            selector.includes("menuitemcheckbox") ? items : active,
        },
        ElementFixture,
      ) as T,
  });
}

describe("thinking mode selection", () => {
  it.each([
    ["extended-thinking", "Extended Thinking"],
    ["extended-thinking", "Complex Problem Solving"],
    ["deep-think", "Deep Thinking"],
    ["deep-think", "Max Parallel Reasoning"],
  ] as const)("selects %s by title or subtitle %s", async (mode, label) => {
    const item = new ElementFixture(label);
    await selectFixture(mode, [item], [new ElementFixture(label)]);
    expect(item.clicked).toBe(1);
  });
  it("recognizes accessible labels and normalized data-test-id values", async () => {
    const item = new ElementFixture("", { "aria-label": "Complex Problem Solving" });
    await selectFixture(
      "extended-thinking",
      [item],
      [new ElementFixture("", { "data-test-id": "deselect-extended-thinking" })],
    );
    expect(item.clicked).toBe(1);
  });
  it("does not toggle an already checked item off", async () => {
    const item = new ElementFixture("Extended Thinking", { "aria-checked": "true" });
    await selectFixture("extended-thinking", [item], [new ElementFixture("Extended Thinking")]);
    expect(item.clicked).toBe(0);
  });
  it("rejects the wrong active mode before prompt submission", async () => {
    await expect(
      selectFixture(
        "extended-thinking",
        [new ElementFixture("Extended Thinking")],
        [new ElementFixture("Deep Think")],
      ),
    ).rejects.toThrow("did not appear selected");
  });
  it.each(["missing", "ambiguous", "hidden", "disabled"])("rejects %s choices", async (kind) => {
    const items =
      kind === "missing"
        ? []
        : kind === "ambiguous"
          ? [new ElementFixture("Extended Thinking"), new ElementFixture("Extended Thinking")]
          : [
              new ElementFixture(
                "Extended Thinking",
                kind === "disabled" ? { "aria-disabled": "true" } : {},
                kind !== "hidden",
              ),
            ];
    await expect(selectFixture("extended-thinking", items, [])).rejects.toThrow("unambiguously");
    expect(items.every((item) => item.clicked === 0)).toBe(true);
  });
});

test("conflicting active modes fail before submission", async () => {
  await expect(
    selectFixture(
      "extended-thinking",
      [new ElementFixture("Extended Thinking")],
      [new ElementFixture("Extended Thinking"), new ElementFixture("Deep Think")],
    ),
  ).rejects.toThrow("did not appear selected");
});

// Fake Gemini mode picker: tier radios, a "Thinking level" submenu, and a picker button label.
interface FakePickerOptions {
  carbonUpsell?: boolean;
  noLevels?: boolean;
  ignoreLevelClick?: boolean;
  staleButtonLabel?: boolean;
  closeOnTierClick?: boolean;
  buttonAppearsAfter?: number;
  wrappedPicker?: boolean;
  staleButtonLevel?: boolean;
  /** Rows as Gemini shows them once the daily limit is used up: title and reset time, no tier name. */
  limitRows?: [hydrogen: string, neon: string];
}

class PickerElement {
  clicked = 0;
  children: Record<string, PickerElement> = {};
  constructor(
    public textContent: string,
    private readonly attrs: () => Record<string, string | null>,
    private readonly onClick: () => void = () => {},
    private readonly isShown: () => boolean = () => true,
  ) {}
  getAttribute(name: string) {
    return this.attrs()[name] ?? null;
  }
  hasAttribute(name: string) {
    return this.attrs()[name] != null;
  }
  getClientRects() {
    return this.isShown() ? [{}] : [];
  }
  querySelectorAll() {
    return [];
  }
  querySelector(selector: string) {
    return this.children[selector] ?? null;
  }
  click() {
    this.clicked++;
    this.onClick();
  }
}

function createFakePicker(options: FakePickerOptions = {}) {
  const page = { tier: "Neon", level: "medium", menuOpen: false, levelsOpen: false };
  const expressions: string[] = [];
  let buttonLookups = 0;
  const closeAll = () => {
    page.menuOpen = false;
    page.levelsOpen = false;
  };
  const toggleMenu = () => {
    page.menuOpen = !page.menuOpen;
    page.levelsOpen = false;
  };
  const label = () =>
    `Open mode picker, currently ${page.tier} ${options.staleButtonLevel ? "Medium" : page.level === "high" ? "High" : "Medium"}`;
  const button = new PickerElement(
    "",
    () => ({
      "aria-label": options.staleButtonLabel
        ? "Open mode picker, currently Neon"
        : `Open mode picker, currently ${page.tier}${page.level === "high" ? " High" : ""}`,
      "aria-expanded": page.menuOpen ? "true" : "false",
    }),
    toggleMenu,
  );
  const wrappedButton = new PickerElement("NeonHigh", () => ({}));
  wrappedButton.children[":scope > button"] = new PickerElement(
    "",
    () => ({ "aria-label": label() }),
    toggleMenu,
  );
  const menu = new PickerElement("", () => ({ "data-visible": String(page.menuOpen) }));
  const tierRow = (text: string, tier: string, modeId: string) =>
    new PickerElement(
      text,
      () => ({
        "aria-checked": String(page.tier === tier),
        "data-mode-id": modeId,
        "aria-disabled": String(
          Boolean(options.limitRows) && modeId.length === 16 && tier !== "Auto",
        ),
      }),
      () => {
        if (modeId.startsWith("upsell")) return;
        page.tier = tier;
        if (options.closeOnTierClick) closeAll();
      },
      () => page.menuOpen,
    );
  const tiers = [
    tierRow("Auto Adapts to your needs", "Auto", "8c46e95b1a07cecc"),
    tierRow(options.limitRows?.[0] ?? "Everyday help 4 Hydrogen", "Hydrogen", "56fdd199312815e2"),
    tierRow(options.limitRows?.[1] ?? "Deeper analysis 4 Neon New", "Neon", "e6fa609c3fa255c0"),
    tierRow(
      "Code & complex work 4 Carbon",
      "Carbon",
      options.carbonUpsell === false ? "carbonid" : "upsell_MODE_CATEGORY_ULTRA",
    ),
  ];
  const levelRow = (text: string, level: string) =>
    new PickerElement(
      text,
      () => ({ "aria-checked": String(page.level === level) }),
      () => {
        if (!options.ignoreLevelClick) page.level = level;
        closeAll();
      },
      () => page.menuOpen && page.levelsOpen,
    );
  const levels = options.noLevels
    ? []
    : [
        levelRow("Low Fast and efficient", "low"),
        levelRow("Medium Balanced depth", "medium"),
        levelRow("High Extra thorough", "high"),
      ];
  const submenu = new PickerElement(
    "Thinking level",
    () => ({ value: "thinking_level", "aria-haspopup": "true" }),
    () => {
      page.levelsOpen = true;
    },
    () => page.menuOpen,
  );
  const editor = new PickerElement("", () => ({}));
  const document = {
    body: {
      innerText: "",
      dispatchEvent: () => {
        if (!options.wrappedPicker) closeAll();
      },
    },
    activeElement: null,
    querySelector: (selector: string) =>
      selector.includes("ql-editor") ? editor : selector.includes("send-button") ? button : null,
    querySelectorAll: (selector: string) => {
      if (selector.includes("bard-mode-menu-button")) {
        buttonLookups++;
        return buttonLookups > (options.buttonAppearsAfter ?? 0)
          ? [options.wrappedPicker ? wrappedButton : button]
          : [];
      }
      if (selector.includes("gem-mode-menu"))
        return options.wrappedPicker && page.menuOpen ? [menu] : [];
      if (selector.includes('[role="menuitemradio"]')) return [...tiers, ...levels];
      if (selector.includes('[role="menuitem"]')) return [submenu];
      return [];
    },
  };
  const ctx = (tier: "Hydrogen" | "Neon" | "Carbon", level: "low" | "medium" | "high") => ({
    prompt: "synthetic prompt",
    delay: async () => {},
    state: { gemini4: { tier, level } } as Record<string, unknown>,
    evaluate: async <T>(expression: string) => {
      expressions.push(expression);
      return new Function(
        "document",
        "HTMLElement",
        "KeyboardEvent",
        "location",
        `return ${expression}`,
      )(
        document,
        PickerElement,
        class {
          constructor(
            readonly type: string,
            readonly init: unknown,
          ) {}
        },
        { href: "https://gemini.google.com/app" },
      ) as T;
    },
  });
  return { page, tiers, ctx, expressions };
}

describe("Gemini 4 mode picker selection", () => {
  it("uses the nested button and overlay state to verify Neon High in the new picker", async () => {
    const picker = createFakePicker({ wrappedPicker: true });
    const ctx = picker.ctx("Neon", "high");
    await geminiThinkingDomProvider.selectMode!(ctx);
    expect(picker.page).toMatchObject({ tier: "Neon", level: "high", menuOpen: false });
    expect(ctx.state.gemini4Result).toMatchObject({
      buttonLabel: "Open mode picker, currently Neon High",
      levelStatus: "switched",
      verified: true,
    });
    const next = picker.ctx("Neon", "high");
    await geminiThinkingDomProvider.selectMode!(next);
    expect(next.state.gemini4Result).toMatchObject({ levelStatus: "already-selected" });
    expect(picker.page.menuOpen).toBe(false);
  });

  it("does not send if the new picker still displays Neon Medium", async () => {
    const picker = createFakePicker({ wrappedPicker: true, staleButtonLevel: true });
    const ctx = picker.ctx("Neon", "high");
    await expect(runProviderSubmissionFlow(geminiThinkingDomProvider, ctx)).rejects.toThrow(
      'reads "Open mode picker, currently Neon Medium"',
    );
    expect(ctx.state.gemini4Result).toBeUndefined();
    expect(picker.expressions.some((expression) => expression.includes("send-button"))).toBe(false);
  });

  it("selects the tier and thinking level and records the verified selection", async () => {
    const picker = createFakePicker();
    const ctx = picker.ctx("Hydrogen", "high");
    await geminiThinkingDomProvider.selectMode!(ctx);
    expect(picker.page).toMatchObject({ tier: "Hydrogen", level: "high", menuOpen: false });
    expect(ctx.state.gemini4Result).toMatchObject({
      tier: "Hydrogen",
      level: "high",
      tierStatus: "switched",
      levelStatus: "switched",
      verified: true,
    });
  });

  it("reopens the picker when choosing a tier closes it", async () => {
    const picker = createFakePicker({ closeOnTierClick: true });
    const ctx = picker.ctx("Neon", "low");
    await geminiThinkingDomProvider.selectMode!(ctx);
    expect(picker.page).toMatchObject({ tier: "Neon", level: "low" });
    expect(ctx.state.gemini4Result).toMatchObject({ tierStatus: "already-selected" });
  });

  it("waits for the picker button rendered after the editor", async () => {
    const picker = createFakePicker({ buttonAppearsAfter: 3 });
    const ctx = picker.ctx("Neon", "high");
    await geminiThinkingDomProvider.selectMode!(ctx);
    expect(ctx.state.gemini4Result).toMatchObject({ tier: "Neon", level: "high", verified: true });
  });

  it("gives up on a missing picker button at the UI timeout", async () => {
    const picker = createFakePicker({ buttonAppearsAfter: 1_000 });
    const ctx = picker.ctx("Neon", "high");
    ctx.state.inputTimeoutMs = 2_000;
    await expect(geminiThinkingDomProvider.selectMode!(ctx)).rejects.toThrow(
      "bard-mode-menu-button not found",
    );
    expect(picker.expressions.filter((e) => e.includes("bard-mode-menu-button")).length).toBe(4);
  });

  it("refuses an upsell tier without clicking it", async () => {
    const picker = createFakePicker();
    await expect(
      geminiThinkingDomProvider.selectMode!(picker.ctx("Carbon", "high")),
    ).rejects.toThrow("not available on this Google account");
    expect(picker.tiers[3]?.clicked).toBe(0);
    expect(picker.page.tier).toBe("Neon");
  });

  it.each([
    [
      "English",
      "Everyday help Limit resets Dec 18, 4:42 PM",
      "Deeper analysis Limit resets Dec 18, 4:42 PM",
    ],
    [
      "Italian",
      "Aiuto quotidiano Il limite si reimposta il 18 dic, 16:42",
      "Analisi più approfondita Il limite si reimposta il 18 dic, 16:42",
    ],
  ] as const)(
    "names the reset time when the %s Neon row has hit its limit",
    async (_lang, hydrogen, neon) => {
      const picker = createFakePicker({ wrappedPicker: true, limitRows: [hydrogen, neon] });
      picker.page.tier = "Auto";
      await expect(
        geminiThinkingDomProvider.selectMode!(picker.ctx("Neon", "high")),
      ).rejects.toThrow(`Gemini 4 Neon is not available on this Google account (${neon})`);
      expect(picker.tiers[2]?.clicked).toBe(0);
      expect(picker.page).toMatchObject({ tier: "Auto", menuOpen: false });
    },
  );

  it("refuses when the thinking level option is missing", async () => {
    const picker = createFakePicker({ noLevels: true });
    await expect(geminiThinkingDomProvider.selectMode!(picker.ctx("Neon", "high"))).rejects.toThrow(
      'unique, enabled "High" thinking level',
    );
  });

  it.each([
    ["the level does not read back as checked", { ignoreLevelClick: true }, "did not read back"],
    ["the button still names another tier", { staleButtonLabel: true }, "not Gemini 4 Hydrogen"],
  ] as const)("does not send when %s", async (_name, options, message) => {
    const picker = createFakePicker(options);
    await expect(
      runProviderSubmissionFlow(geminiThinkingDomProvider, picker.ctx("Hydrogen", "high")),
    ).rejects.toThrow(message);
    expect(picker.expressions.some((expression) => expression.includes("execCommand"))).toBe(false);
    expect(picker.expressions.some((expression) => expression.includes("send-button"))).toBe(false);
  });

  it("reads the tier from the button and tolerates the level suffix", () => {
    expect(gemini4ButtonShowsTier("Open mode picker, currently Neon High", "Neon")).toBe(true);
    expect(gemini4ButtonShowsTier("Open mode picker, currently Neon", "Hydrogen")).toBe(false);
    expect(gemini4ButtonShowsTier(null, "Neon")).toBe(false);
    // The button text can glue tier and level together when the page has no space between spans.
    expect(gemini4ButtonShowsTier("NeonHigh", "Neon")).toBe(true);
    expect(gemini4ButtonShowsTier("NeonHigh", "Hydrogen")).toBe(false);
    expect(gemini4ButtonShowsTier("HydrogenNeon", "Neon")).toBe(false);
  });
});

describe("prompt typing", () => {
  function typingContext(
    editor: { textContent: string },
    insertText?: (text: string) => Promise<void>,
  ) {
    class Editor {}
    Object.setPrototypeOf(editor, Editor.prototype);
    Object.assign(editor, { focus: () => {} });
    return {
      prompt: "hello gemini",
      delay: async () => {},
      insertText,
      evaluate: async <T>(expression: string) =>
        new Function("document", "HTMLElement", `return ${expression}`)(
          { querySelector: () => editor },
          Editor,
        ) as T,
    };
  }

  it("uses trusted insertText and checks the editor content", async () => {
    const editor = { textContent: "stale" };
    const insertText = vi.fn(async (text: string) => {
      editor.textContent = text;
    });
    await geminiThinkingDomProvider.typePrompt(typingContext(editor, insertText));
    expect(insertText).toHaveBeenCalledWith("hello gemini");
    expect(editor.textContent).toBe("hello gemini");
  });

  it("fails when trusted insertion leaves the editor empty", async () => {
    const editor = { textContent: "" };
    await expect(
      geminiThinkingDomProvider.typePrompt(typingContext(editor, async () => {})),
    ).rejects.toThrow("Failed to type Gemini prompt (status=empty)");
  });
});
