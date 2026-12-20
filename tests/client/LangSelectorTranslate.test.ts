import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activeQuickLang,
  dispatchQuickLang,
} from "../../src/client/components/QuickMechanicsGuide";
import { LangSelector } from "../../src/client/LangSelector";
import { translateText } from "../../src/client/Utils";

// applyTranslation/changeLanguage are private; drive them through a cast, the
// same way GameInfoView.test.ts does. Constructing without attaching skips
// connectedCallback's full language bootstrap.
function makeSelector(translations: Record<string, string>): LangSelector {
  const selector = new LangSelector();
  selector.translations = translations;
  selector.defaultTranslations = translations;
  return selector;
}

afterEach(() => {
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-territory");
  document.documentElement.removeAttribute("lang");
  delete document.documentElement.dataset.purefrontEntry;
  delete window.BOOTSTRAP_CONFIG;
  localStorage.removeItem("lang");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("LangSelector applyTranslation", () => {
  it("writes resolved data-i18n keys and skips unresolvable ones", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    document.body.innerHTML = `
      <span data-i18n="test.hello"></span>
      <span data-i18n="test.bogus">untouched</span>
    `;
    const selector = makeSelector({
      "main.title": "OpenFront",
      "test.hello": "Hello",
      // Malformed map value: translateText hands it back as null, which the
      // loop must skip with a warning instead of blanking the node.
      "test.bogus": null as unknown as string,
    });

    (selector as unknown as { applyTranslation(): void }).applyTranslation();

    expect(
      document.querySelector('[data-i18n="test.hello"]')!.textContent,
    ).toBe("Hello");
    expect(
      document.querySelector('[data-i18n="test.bogus"]')!.textContent,
    ).toBe("untouched");
    expect(warn).toHaveBeenCalledWith("Translation key not found: test.bogus");
    expect(document.title).toBe("OpenFront");
  });
});

describe("LangSelector translateText", () => {
  it("warns and returns the key itself when it is not found", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const selector = makeSelector({});

    expect(selector.translateText("missing.key")).toBe("missing.key");
    expect(warn).toHaveBeenCalledWith("Translation key not found: missing.key");
  });

  it("substitutes {placeholders} from params", () => {
    const selector = makeSelector({
      "test.greeting": "Hello {name}, {count} new messages",
    });

    expect(
      selector.translateText("test.greeting", { name: "Sam", count: 3 }),
    ).toBe("Hello Sam, 3 new messages");
  });
});

describe("LangSelector language loading", () => {
  it.each([
    ["zh-CN", null, "zh-CN", "极简战线", "开始对局"],
    ["en-US", "zh-CN", "zh-CN", "极简战线", "开始对局"],
    ["zh-CN", "en", "en", "PureFront", "Play now"],
    ["zh-TW", null, "zh-CN", "极简战线", "开始对局"],
    ["zh-CN", "fr", "en", "PureFront", "Play now"],
  ] as const)(
    "translates the first quick menu render with browser %s and saved language %s",
    (browser, saved, lang, title, play) => {
      document.documentElement.setAttribute("data-territory", "");
      vi.spyOn(navigator, "language", "get").mockReturnValue(browser);
      if (saved) localStorage.setItem("lang", saved);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const selector = new LangSelector();
      selector.hidden = true;
      document.body.append(selector);

      // The menu reads these in its first render, before any pending promise.
      expect(translateText("quick_play.title")).toBe(title);
      expect(translateText("quick_play.play")).toBe(play);
      expect(activeQuickLang()).toBe(lang);
      expect(document.documentElement.lang).toBe(lang);
      expect(document.title).toBe(title);
      expect(localStorage.getItem("lang")).toBe(saved);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("applies both quick toggles immediately when switching EN → 中 → EN", async () => {
    document.documentElement.setAttribute("data-territory", "");
    localStorage.setItem("lang", "en");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const selector = new LangSelector();
    selector.hidden = true;
    document.body.append(selector);

    dispatchQuickLang("zh-CN");
    expect(translateText("quick_play.title")).toBe("极简战线");
    expect(document.documentElement.lang).toBe("zh-CN");
    dispatchQuickLang("en");
    expect(translateText("quick_play.title")).toBe("PureFront");
    expect(document.documentElement.lang).toBe("en");
    await selector.updateComplete;
    expect(activeQuickLang()).toBe("en");
    expect(document.title).toBe("PureFront");
    expect(localStorage.getItem("lang")).toBe("en");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores a late startup dictionary after a manual selection", async () => {
    localStorage.setItem("lang", "fr");
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => pending),
    );
    const selector = new LangSelector();
    const loader = selector as unknown as {
      initializeLanguage(): Promise<void>;
      changeLanguage(lang: string): Promise<void>;
    };
    const startup = loader.initializeLanguage();
    await loader.changeLanguage("en");
    finish(Response.json({ main: { title: "Ancien" } }));
    await startup;
    expect(selector.currentLang).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(selector.translateText("main.title")).not.toBe("Ancien");
    expect(localStorage.getItem("lang")).toBe("en");
  });

  it("keeps the hidden static translator working without fetching missing flags or locales", async () => {
    document.documentElement.dataset.purefrontEntry =
      "/html/123/index.html?v=456";
    window.BOOTSTRAP_CONFIG = {
      assetManifest: { "lang/zh-CN.json": "/_assets/lang/zh-CN.hash.json" },
      cdnBase: "https://html.itch.zone/html/123",
    };
    localStorage.setItem("lang", "fr");
    const fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ main: { title: "中文" } }),
    }));
    vi.stubGlobal("fetch", fetch);
    const selector = new LangSelector();
    selector.hidden = true;
    document.body.appendChild(selector);
    await vi.waitFor(() => expect(selector.translations).toBeDefined());
    expect(selector.currentLang).toBe("en");
    expect(selector.querySelector("img")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    window.dispatchEvent(
      new CustomEvent("language-selected", { detail: { lang: "zh-CN" } }),
    );
    await vi.waitFor(() => expect(selector.currentLang).toBe("zh-CN"));
    expect(fetch).toHaveBeenCalledWith(
      "https://html.itch.zone/html/123/_assets/lang/zh-CN.hash.json",
    );
    expect(selector.querySelector("img")).toBeNull();
  });

  it("flattens fetched translations, warning on non-string non-object values", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          main: { title: "Titre" },
          bogus: [1, 2],
        }),
      })),
    );
    const selector = makeSelector({});

    await (
      selector as unknown as { changeLanguage(lang: string): Promise<void> }
    ).changeLanguage("fr");

    expect(selector.currentLang).toBe("fr");
    expect(selector.translations).toEqual({ "main.title": "Titre" });
    // The array value is dropped, not flattened.
    expect(warn).toHaveBeenCalledWith("Unknown type", "object", [1, 2]);
  });
});
