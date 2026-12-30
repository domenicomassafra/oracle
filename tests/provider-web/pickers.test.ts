import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readLatestGrokAnswer,
  waitForStableAnswer,
  resolveClaudeEffort,
  resolveProviderWebTarget,
  selectClaudeModel,
  selectGrokMode,
  type PickerDriver,
} from "../../src/provider-web/executor.js";

// Minimal fake of the Claude/Grok pickers: production page functions run against it.
class PickerNode {
  clicked = 0;
  hovered = 0;
  extra: Record<string, string> = {};
  visible = true;
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  onHover: () => void = () => {};
  constructor(
    readonly role: string | null,
    private readonly text: () => string,
    private readonly attrs: () => Record<string, string | null>,
    private readonly onClick: () => void = () => {},
  ) {}
  // Real pages glue name and description in textContent; innerText keeps the line break.
  get textContent() {
    return this.text().replace(/\n/g, "");
  }
  get innerText() {
    return this.text();
  }
  getAttribute(name: string) {
    if (name === "role") return this.role;
    return this.extra[name] ?? this.attrs()[name] ?? null;
  }
  setAttribute(name: string, value: string) {
    this.extra[name] = value;
  }
  removeAttribute(name: string) {
    delete this.extra[name];
  }
  focus() {}
  dispatchEvent(event: { type?: string }) {
    if (event.type === "pointermove") this.onHover();
    return true;
  }
  hasAttribute(name: string) {
    return this.getAttribute(name) !== null;
  }
  click() {
    this.clicked += 1;
    this.onClick();
  }
}

function installDocument(button: PickerNode, items: () => PickerNode[]) {
  const globals = globalThis as Record<string, unknown>;
  globals.HTMLElement = PickerNode;
  globals.document = {
    querySelectorAll: (selector: string) => {
      if (selector === "button") return [button];
      const roles = [...selector.matchAll(/role="([^"]+)"/g)].map((match) => match[1]);
      return items().filter((item) => item.role && roles.includes(item.role));
    },
  };
}

afterEach(() => {
  const globals = globalThis as Record<string, unknown>;
  delete globals.document;
  delete globals.HTMLElement;
});

function driverFor(
  page: { menuOpen: boolean; submenuOpen: boolean },
  hoverTarget?: () => PickerNode | undefined,
) {
  const evaluated: string[] = [];
  const driver: PickerDriver = {
    evaluate: async (fn, arg) => {
      evaluated.push(fn.name);
      return fn(arg);
    },
    pressEscape: async () => {
      page.menuOpen = false;
      page.submenuOpen = false;
    },
    sleep: async () => {},
    hover: hoverTarget
      ? async (selector: string) => {
          const target = hoverTarget();
          if (selector.includes("data-oracle-hover") && target?.extra["data-oracle-hover"]) {
            target.hovered += 1;
            page.submenuOpen = true;
          }
        }
      : undefined,
  };
  return { driver, evaluated };
}

const EFFORT_LABELS = { low: "Basso", medium: "Medio", high: "Alto", extra: "Extra", max: "Max" };

function claudePage(
  options: {
    noOpus?: boolean;
    noEffortMenu?: boolean;
    ignoreEffortClick?: boolean;
    closeOnModelClick?: boolean;
    syntheticHover?: boolean;
    jsEffortClickIgnored?: boolean;
    labelLagReads?: number;
    staleEffortRows?: boolean;
  } = {},
) {
  const page = {
    model: "Sonnet 5.5",
    effort: "high" as keyof typeof EFFORT_LABELS,
    menuOpen: false,
    submenuOpen: false,
  };
  // The real button label follows the effort change after a delay (counted in reads here).
  let shownEffort = page.effort;
  let lag = 0;
  const button = new PickerNode(
    null,
    () => "",
    () => ({
      "aria-label": `Modello: ${page.model} ${EFFORT_LABELS[readEffort()]}`,
      "aria-expanded": String(page.menuOpen),
    }),
    () => {
      page.menuOpen = !page.menuOpen;
      page.submenuOpen = false;
    },
  );
  function readEffort() {
    if (shownEffort !== page.effort) {
      if (lag >= (options.labelLagReads ?? 0)) shownEffort = page.effort;
      else lag += 1;
    }
    return shownEffort;
  }
  const modelRow = (name: string, description: string) =>
    new PickerNode(
      "menuitemradio",
      () => `${name}\n${description}`,
      () => ({ "aria-checked": String(page.model === name) }),
      () => {
        page.model = name;
        if (options.closeOnModelClick) page.menuOpen = false;
      },
    );
  const fable = new PickerNode(
    "menuitem",
    () => "Fable 5.2\nRichiede crediti di utilizzo\nAcquista crediti",
    () => ({}),
  );
  const models = [
    fable,
    ...(options.noOpus ? [] : [modelRow("Opus 5.5", "Per lavori complessi e attività quotidiane")]),
    modelRow("Sonnet 5.5", "Più efficiente per le attività quotidiane"),
    modelRow("Haiku 5.5", "Più veloce per risposte rapide"),
  ];
  const effortMenu = new PickerNode(
    "menuitem",
    () => `Impegno\n${EFFORT_LABELS[page.effort]}`,
    () => ({ "aria-haspopup": "menu" }),
    // Radix: click() on the trigger does nothing; hovering opens the submenu.
    () => {},
  );
  effortMenu.onHover = () => {
    if (options.syntheticHover) page.submenuOpen = true;
  };
  const effortRow = (effort: keyof typeof EFFORT_LABELS, text: string) =>
    new PickerNode(
      "menuitemradio",
      () => text,
      () => ({ "aria-checked": String(page.effort === effort) }),
      () => {
        if (!options.ignoreEffortClick && !options.jsEffortClickIgnored) page.effort = effort;
        page.menuOpen = false;
        page.submenuOpen = false;
      },
    );
  const staleRows = options.staleEffortRows
    ? ["Basso", "Extra"].map((text) => {
        const node = new PickerNode(
          "menuitemradio",
          () => text,
          () => ({}),
        );
        node.visible = false;
        return node;
      })
    : [];
  const efforts = [
    effortRow("low", "Basso"),
    effortRow("medium", "Medio\nConsigliato"),
    effortRow("high", "Alto"),
    effortRow("extra", "Extra"),
    effortRow("max", "Max\nUtilizzo 5× o superiore"),
  ];
  installDocument(button, () =>
    page.menuOpen
      ? [
          ...models,
          ...(options.noEffortMenu ? [] : [effortMenu]),
          ...(page.submenuOpen ? efforts : []),
          ...staleRows,
        ]
      : [],
  );
  const realClick = async (selector: string) => {
    const target = efforts.find((row) => row.extra["data-oracle-click"]);
    if (selector.includes("data-oracle-click") && target) {
      page.effort = (Object.keys(EFFORT_LABELS) as Array<keyof typeof EFFORT_LABELS>)[
        efforts.indexOf(target)
      ]!;
      page.menuOpen = false;
      page.submenuOpen = false;
    }
  };
  return {
    page,
    fable,
    effortMenu,
    efforts,
    realClick,
    ...driverFor(page, options.syntheticHover ? undefined : () => effortMenu),
  };
}

describe("Claude web picker", () => {
  it("selects model and effort and verifies both from the page", async () => {
    const { page, driver } = claudePage({ closeOnModelClick: true });
    const selection = await selectClaudeModel(driver, {
      label: "Opus 5.5",
      effort: "extra",
      strict: true,
    });
    expect(page).toMatchObject({ model: "Opus 5.5", effort: "extra", menuOpen: false });
    expect(selection).toMatchObject({
      buttonLabel: "Opus 5.5 Extra",
      modelStatus: "switched",
      effortLabel: "Extra",
      effortStatus: "switched",
      effortVerified: true,
    });
  });

  it("opens the effort submenu by real hover, not click", async () => {
    const { effortMenu, driver } = claudePage();
    await selectClaudeModel(driver, { label: "Opus 5.5", effort: "max", strict: true });
    expect(effortMenu.clicked).toBe(0);
    expect(effortMenu.hovered).toBeGreaterThan(0);
  });

  it("falls back to synthetic pointer events when no real hover is available", async () => {
    const globals = globalThis as Record<string, unknown>;
    globals.PointerEvent = class {
      constructor(readonly type: string) {}
    };
    try {
      const { page, driver } = claudePage({ syntheticHover: true });
      await selectClaudeModel(driver, { label: "Opus 5.5", effort: "low", strict: true });
      expect(page.effort).toBe("low");
    } finally {
      delete globals.PointerEvent;
    }
  });

  it("waits for the picker label that updates after the effort click", async () => {
    const { driver } = claudePage({ labelLagReads: 6, staleEffortRows: true });
    const selection = await selectClaudeModel(driver, {
      label: "Opus 5.5",
      effort: "extra",
      strict: true,
    });
    expect(selection).toMatchObject({ buttonLabel: "Opus 5.5 Extra", effortVerified: true });
  });

  it("retries the effort with a real mouse click when element.click() does not take", async () => {
    const page = claudePage({ jsEffortClickIgnored: true });
    page.driver.click = page.realClick;
    const selection = await selectClaudeModel(page.driver, {
      label: "Opus 5.5",
      effort: "extra",
      strict: true,
    });
    expect(page.page.effort).toBe("extra");
    expect(selection).toMatchObject({ effortStatus: "switched", effortVerified: true });
  });

  it("keeps and records the current effort when none is requested", async () => {
    const { page, driver } = claudePage();
    const selection = await selectClaudeModel(driver, {
      label: "Sonnet 5.5",
      effort: null,
      strict: true,
    });
    expect(page.effort).toBe("high");
    expect(selection).toMatchObject({
      modelStatus: "already-selected",
      effortLabel: "Alto",
      effortStatus: null,
      effortVerified: false,
    });
  });

  it("refuses the paid Fable row without clicking it", async () => {
    const { fable, driver } = claudePage();
    await expect(
      selectClaudeModel(driver, { label: "Fable 5.2", effort: null, strict: false }),
    ).rejects.toThrow("requires paid usage credits");
    expect(fable.clicked).toBe(0);
  });

  it("refuses a model the account does not offer", async () => {
    const { driver } = claudePage({ noOpus: true });
    await expect(
      selectClaudeModel(driver, { label: "Opus 5.5", effort: null, strict: false }),
    ).rejects.toThrow("is not offered by this account");
  });

  it("refuses under strict when the effort menu is missing", async () => {
    const { driver } = claudePage({ noEffortMenu: true });
    await expect(
      selectClaudeModel(driver, { label: "Opus 5.5", effort: "low", strict: true }),
    ).rejects.toThrow("refusing to submit under strict");
  });

  it("refuses under strict when the effort does not read back", async () => {
    const { driver } = claudePage({ ignoreEffortClick: true });
    await expect(
      selectClaudeModel(driver, { label: "Opus 5.5", effort: "low", strict: true }),
    ).rejects.toThrow("did not read back as selected");
  });

  it("records an unconfirmed effort as unverified outside strict", async () => {
    const { driver } = claudePage({ ignoreEffortClick: true });
    const selection = await selectClaudeModel(driver, {
      label: "Opus 5.5",
      effort: "low",
      strict: false,
    });
    expect(selection).toMatchObject({ effortStatus: "unverified", effortVerified: false });
  });
});

function grokPage(options: { ignoreClick?: boolean; noVeloce?: boolean } = {}) {
  const page = { mode: "Build", menuOpen: false, submenuOpen: false };
  const button = new PickerNode(
    null,
    () => "",
    () => ({ "aria-label": `Modello: ${page.mode}`, "aria-expanded": String(page.menuOpen) }),
    () => {
      page.menuOpen = !page.menuOpen;
    },
  );
  const row = (mode: string, text: string) =>
    new PickerNode(
      "menuitemcheckbox",
      () => text,
      () => ({ "aria-checked": String(page.mode === mode) }),
      () => {
        if (!options.ignoreClick) page.mode = mode;
        page.menuOpen = false;
      },
    );
  const rows = [
    ...(options.noVeloce ? [] : [row("Veloce", "Veloce")]),
    row("Build", "Build"),
    row("Auto", "Auto\nRichiede SuperGrok"),
    row("Esperto", "Esperto\nRichiede SuperGrok"),
    row("Pesante", "Pesante\nRichiede SuperGrok"),
  ];
  installDocument(button, () => (page.menuOpen ? rows : []));
  return { page, rows, ...driverFor(page) };
}

describe("Grok web picker", () => {
  it("selects Veloce and verifies the checked mode", async () => {
    const { page, driver } = grokPage();
    await expect(selectGrokMode(driver)).resolves.toEqual({
      buttonLabel: "Veloce",
      status: "switched",
    });
    expect(page).toMatchObject({ mode: "Veloce", menuOpen: false });
  });

  it("refuses a SuperGrok mode without clicking it", async () => {
    const { rows, driver } = grokPage();
    await expect(
      selectGrokMode(driver, { label: "Esperto", terms: ["esperto", "expert"] }),
    ).rejects.toThrow("requires a paid SuperGrok plan");
    expect(rows.every((item) => item.clicked === 0)).toBe(true);
  });

  it("refuses a missing mode", async () => {
    const { driver } = grokPage({ noVeloce: true });
    await expect(selectGrokMode(driver)).rejects.toThrow("is missing in the picker");
  });

  it("fails before submission when the mode does not stick", async () => {
    const { driver } = grokPage({ ignoreClick: true });
    await expect(selectGrokMode(driver)).rejects.toThrow("did not stick");
  });
});

describe("Grok answer extraction", () => {
  it("drops the Grok header line", () => {
    expect(
      readLatestGrokAnswer([
        { innerText: "Grok\nOK-1040-GROK", textContent: "GrokOK-1040-GROK" },
      ] as never),
    ).toBe("OK-1040-GROK");
    expect(readLatestGrokAnswer([{ innerText: "Grok is fine" }] as never)).toBe("Grok is fine");
  });
});

describe("Grok answer completion", () => {
  const run = async (
    at: (ms: number) => { text: string; generating: boolean },
    timeout: number,
  ) => {
    vi.useFakeTimers();
    const start = Date.now();
    const result = waitForStableAnswer(async () => at(Date.now() - start), timeout).catch(
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(timeout + 1_000);
    vi.useRealTimers();
    return result;
  };

  it("survives a pause and keeps reading past 15 s", async () => {
    const at = (ms: number) => ({ text: ms < 20_000 ? "a" : "ab", generating: ms < 22_000 });
    expect(await run(at, 60_000)).toBe("ab");
  });

  it("fails instead of returning a cut answer", async () => {
    expect(await run((ms) => ({ text: String(ms), generating: true }), 10_000)).toMatch(
      "truncated",
    );
  });
});

describe("Claude web mapping", () => {
  it.each([
    [undefined, null],
    ["light", "low"],
    ["standard", "medium"],
    ["extended", "high"],
    ["heavy", "extra"],
    ["extra-high", "extra"],
    ["max", "max"],
  ] as const)("maps thinking time %s to effort %s", (level, effort) => {
    expect(resolveClaudeEffort(level)).toBe(effort);
  });

  it("rejects thinking times Claude cannot express", () => {
    expect(() => resolveClaudeEffort("pro")).toThrow(/Claude web effort supports/);
  });

  it("accepts dotted Claude model spellings", () => {
    expect(resolveProviderWebTarget("claude-opus-5.5")).toMatchObject({ label: "Opus 5.5" });
  });
});
