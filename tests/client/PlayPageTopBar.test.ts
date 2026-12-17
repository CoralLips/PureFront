import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { isOnCrazyGames } = vi.hoisted(() => ({
  isOnCrazyGames: vi.fn(() => false),
}));
vi.mock("../../src/client/CrazyGamesSDK", () => ({
  crazyGamesSDK: {
    isOnCrazyGames,
    getUsername: vi.fn(async () => null),
    getUserProfile: vi.fn(async () => null),
    showAuthPrompt: vi.fn(async () => null),
    addAuthListener: vi.fn(),
  },
}));
vi.mock("@openfront/shared/AssetUrls", () => ({
  assetUrl: (path: string) => path,
}));

// These tests exercise page structure, so resolve only the mounted children's
// data reads locally; unrelated account and shop API functions stay real.
vi.mock("../../src/client/Api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/client/Api")>()),
  getNews: vi.fn(async () => [
    {
      id: "homepage-structure-test",
      title: "Homepage test announcement",
      type: "announcement" as const,
      description: "Local news fixture",
    },
  ]),
}));
vi.mock("../../src/client/Cosmetics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/client/Cosmetics")>()),
  getPlayerCosmetics: vi.fn(async () => ({})),
  getCosmeticsHash: vi.fn(async () => null),
}));

// Rendering play-page mounts its children too (news and cosmetic background),
// and some reach for browser APIs jsdom doesn't ship.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

import { PlayPage } from "../../src/client/components/PlayPage";

describe("play-page mobile top bar", () => {
  let el: PlayPage;
  const originalBootstrap = window.BOOTSTRAP_CONFIG;

  async function mount() {
    if (!customElements.get("play-page")) {
      customElements.define("play-page", PlayPage);
    }
    el = document.createElement("play-page") as PlayPage;
    document.body.appendChild(el);
    await el.updateComplete;
    // News also imports its markdown renderer lazily. Waiting for rendered
    // content settles that work before jsdom tears this page down.
    await vi.waitFor(() =>
      expect(el.querySelector("news-box")?.textContent).toContain(
        "Homepage test announcement",
      ),
    );
  }

  afterEach(() => {
    el?.remove();
    window.BOOTSTRAP_CONFIG = originalBootstrap;
    vi.clearAllMocks();
    isOnCrazyGames.mockReturnValue(false);
  });

  const rightSlot = () =>
    Array.from(el.querySelector(".col-start-3")!.children).map((c) =>
      c.tagName.toLowerCase(),
    );

  it.each([false, true])(
    "keeps news and player identity above the game selector when LAN mode is %s",
    async (lanMode) => {
      window.BOOTSTRAP_CONFIG = {
        gameEnv: "dev",
        turnstileSiteKey: "",
        jwtAudience: "localhost",
        gitCommit: "DEV",
        instanceId: "DEV",
        lanMode,
      };
      await mount();

      const news = el.querySelector("news-box");
      const username = el.querySelector("username-input");
      const selector = el.querySelector("game-mode-selector");
      expect(news).not.toBeNull();
      expect(username).not.toBeNull();
      expect(selector).not.toBeNull();
      expect(
        news!.compareDocumentPosition(username!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).not.toBe(0);
      expect(
        username!.compareDocumentPosition(selector!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).not.toBe(0);
      expect(
        news!.parentElement!.querySelector("lan-connection-info"),
      ).toBeNull();
    },
  );

  describe("off CrazyGames", () => {
    beforeEach(mount);

    it("puts the bell/help icons beside the profile menu", () => {
      expect(rightSlot()).toEqual(["nav-utility-icons", "nav-account-menu"]);
    });
  });

  describe("on CrazyGames", () => {
    beforeEach(async () => {
      isOnCrazyGames.mockReturnValue(true);
      await mount();
    });

    it("renders the same controls — the menu covers their sign-in too", () => {
      // News and Help left the hamburger, so the icons have to be here for
      // CrazyGames players; the profile menu's own "Sign in" item hands off to
      // their SDK prompt, so no platform-specific button is needed.
      expect(rightSlot()).toEqual(["nav-utility-icons", "nav-account-menu"]);
    });
  });
});
