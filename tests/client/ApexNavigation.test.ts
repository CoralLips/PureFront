import ejs from "ejs";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientEnv } from "../../src/client/ClientEnv";
import { capturePagePin, resetPagePinForTests } from "../../src/client/PagePin";
import { isPinnedToAVersion } from "../../src/client/ServerList";
import {
  apexPathFor,
  currentPagePath,
  homeHref,
  pureFrontHomePath,
  reloadForUpdate,
} from "../../src/client/Utils";

// A document can sit on a deployment host (cross-host game visit, stale
// bookmark). There, a same-origin reload or a "/" exit re-enters the SAME
// deployment — possibly drained, with an empty lobby list and an outdated
// shell the drain prompt would reload in a loop. Both helpers answer with
// the apex instead, which always fronts the active deployment.
describe("apex-aware navigation", () => {
  const replace = vi.fn<(url: string) => void>();

  // currentPagePath reads the pin captured at boot (PagePin.ts), not the
  // live pathname, so every restubbed location has to drop the captured
  // value -- exactly as a fresh document would.
  function stubPage(host: string, path: string, siteHost?: string) {
    ClientEnv.reset();
    resetPagePinForTests();
    window.BOOTSTRAP_CONFIG = {
      gameEnv: "prod",
      cluster: {
        c: { host: "blue.openfront.io", numWorkers: 2 },
        d: { host: "green.openfront.io", numWorkers: 2 },
      },
      instanceLetter: "d",
      turnstileSiteKey: "k",
      jwtAudience: "openfront.io",
      instanceId: "i",
      gitCommit: "abc",
      ...(siteHost === undefined ? {} : { siteHost }),
    };
    Object.defineProperty(window, "location", {
      value: {
        href: `https://${host}${path}`,
        host,
        pathname: path,
        search: "",
        replace,
      },
      writable: true,
      configurable: true,
    });
  }

  beforeEach(() => {
    replace.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ClientEnv.reset();
    delete window.BOOTSTRAP_CONFIG;
  });

  function bootMenu(path: string, pureFrontStatic: boolean) {
    stubPage("html.itch.zone", path);
    const doc = new DOMParser().parseFromString(
      readFileSync("index.html", "utf8"),
      "text/html",
    );
    const boot = ejs.render(doc.querySelector("script")!.textContent!, {
      pureFrontStatic,
    });
    vi.stubGlobal("document", doc);
    runInNewContext(boot, {
      document: doc,
      window,
      history: { replaceState: vi.fn() },
      location: new URL(window.location.href),
      URL,
      URLSearchParams,
    });
    return doc.documentElement.dataset;
  }

  it.each([
    ["/html/321/index.html?v=17#share", true, true],
    ["/?utm_source=link#%E0%A4", true, true],
    ["/demo/?requeue&lobby#modal=store", true, true],
    ["/demo/#replay-viewer=abcd1234", true, true],
    ["/demo/?classic", true, false],
    ["/#share", false, true],
    ["/v/abc/index.html#share", false, true],
    ["/#modal=unknown", false, true],
    ["/#refreshing", false, true],
    ["/#replay-viewer=bad", false, true],
    ["/#refresh", false, false],
    ["/#purchase-completed?type=stripe", false, false],
    ["/#token-login?token-login=abc", false, false],
    ["/?classic", false, false],
    ["/?requeue", false, false],
    ["/game/abcd1234", false, false],
    ["/#replay-viewer=abcd1234", false, false],
    ["/#modal=single-player&save=abc", false, false],
    ["/#steam-link?token=abc", false, false],
  ] as const)(
    "selects the correct menu at %s (static=%s)",
    (path, standalone, quick) => {
      const data = bootMenu(path, standalone);
      expect("territory" in data).toBe(quick);
      expect("classic" in data).toBe(!quick);
    },
  );

  it("retains all registered modal links on the server build", () => {
    const client = readFileSync("src/client/Main.ts", "utf8");
    const routes = [...client.matchAll(/modalRouter\.register\(\s*"([^"]+)"/g)];
    expect(routes.length).toBeGreaterThan(0);
    for (const [, name] of routes) {
      expect(bootMenu("/#modal=" + name, false).classic, name).toBeDefined();
    }
  });

  it("accepts the legacy picker but ignores unrelated quickMap fragments", () => {
    expect(
      bootMenu("/#modal=single-player&quickMap=Iceland", true).territoryMap,
    ).toBe("Iceland");
    expect(
      bootMenu("/#share&quickMap=Iceland", true).territoryMap,
    ).toBeUndefined();
    expect(
      bootMenu("/?solo-rematch=x#modal=single-player&quickMap=Iceland", true)
        .territoryMap,
    ).toBeUndefined();
  });

  it.each([
    [
      "/html/123/index.html?v=456&solo-rematch=abc",
      "/html/123/index.html?v=456",
    ],
    [
      "/html/123/index.html?live#modal=single-player&quickMap=World",
      "/html/123/index.html",
    ],
    ["/html/123/index.html?classic&v=a%2Bb", "/html/123/index.html?v=a%2Bb"],
    ["/demo/", "/demo/"],
  ])(
    "keeps the boot entry for static history and exits from %s",
    (path, home) => {
      // Run the actual pre-mount script. The address bar may be rewritten later.
      bootMenu(path, true);
      window.location.href = "https://html.itch.zone/game/abc?live";
      expect(pureFrontHomePath()).toBe(home);
      expect(homeHref()).toBe(
        path.includes("?classic") ? home + "&classic" : home,
      );
      reloadForUpdate();
      expect(replace).toHaveBeenCalledWith(homeHref());
    },
  );

  it("homeHref leaves a deployment host for the apex", () => {
    stubPage("green.openfront.io", "/", "openfront.io");
    expect(homeHref()).toBe("https://openfront.io/");
  });

  it("homeHref stays local on the apex and on standalone deployments", () => {
    stubPage("openfront.io", "/", "openfront.io");
    expect(homeHref()).toBe("/");
    stubPage("beta.openfront.io", "/");
    expect(homeHref()).toBe("/");
  });

  it("reloadForUpdate re-enters through the apex, keeping the game path", () => {
    stubPage("green.openfront.io", "/w1/game/dAbCd12345", "openfront.io");
    reloadForUpdate();
    expect(replace).toHaveBeenCalledTimes(1);
    const url = new URL(replace.mock.calls[0][0]);
    expect(url.host).toBe("openfront.io");
    // Worker prefixes are origin-specific; letter routing re-resolves.
    expect(url.pathname).toBe("/game/dAbCd12345");
    expect(url.searchParams.has("v")).toBe(true);
  });

  it("reloadForUpdate stays same-origin on the apex and standalone hosts", () => {
    stubPage("openfront.io", "/", "openfront.io");
    reloadForUpdate();
    stubPage("beta.openfront.io", "/");
    reloadForUpdate();
    for (const call of replace.mock.calls) {
      const url = new URL(call[0]);
      expect(["openfront.io", "beta.openfront.io"]).toContain(url.host);
      expect(url.searchParams.has("v")).toBe(true);
    }
  });

  // Multi-server v2: every version's page is also served at /v/<commit>/,
  // immutably. Reloading such a page as-is re-serves the very bundle the
  // reload is meant to leave behind -- forever, since the version prefix
  // pins it. The update prompt has to ask for the version-free path, which
  // the site answers with `latest`.
  it("reloadForUpdate leaves a /v/<commit>/ page for the version-free path", () => {
    stubPage("openfront.io", "/v/5ccc50a7/game/dAbCd12345", "openfront.io");
    reloadForUpdate();
    expect(replace).toHaveBeenCalledTimes(1);
    const url = new URL(replace.mock.calls[0][0]);
    expect(url.host).toBe("openfront.io");
    expect(url.pathname).toBe("/game/dAbCd12345");
    expect(url.searchParams.has("v")).toBe(true);
  });

  it("reloadForUpdate drops the worker prefix under a version prefix", () => {
    // Both prefixes go, in either order and on either branch: /w1/ was
    // resolved against the old worker count, which the new version may have
    // changed.
    stubPage("openfront.io", "/v/5ccc50a7/w1/game/dAbCd12345", "openfront.io");
    reloadForUpdate();
    const url = new URL(replace.mock.calls[0][0]);
    expect(url.host).toBe("openfront.io");
    expect(url.pathname).toBe("/game/dAbCd12345");
  });

  it("reloadForUpdate drops the version prefix on a standalone host too", () => {
    // No siteHost injected: the reload stays on this host, but still must
    // not ask for the pinned version again.
    stubPage("beta.openfront.io", "/v/5ccc50a7/");
    reloadForUpdate();
    const url = new URL(replace.mock.calls[0][0]);
    expect(url.host).toBe("beta.openfront.io");
    expect(url.pathname).toBe("/");
  });

  it("reloadForUpdate drops both prefixes when re-entering through the apex", () => {
    stubPage(
      "green.openfront.io",
      "/v/5ccc50a7/w1/game/dAbCd12345",
      "openfront.io",
    );
    reloadForUpdate();
    const url = new URL(replace.mock.calls[0][0]);
    expect(url.host).toBe("openfront.io");
    expect(url.pathname).toBe("/game/dAbCd12345");
  });

  it("homeHref leaves a versioned page for the version-free root", () => {
    // "Leave to the menu" should land the player on `latest`, not back on
    // the build they were told to leave.
    stubPage("openfront.io", "/v/5ccc50a7/game/dAbCd12345", "openfront.io");
    expect(homeHref()).toBe("/");
  });

  // History entries are this tab's own URL, not a share link: pressing F5 on
  // one must reload THE BUNDLE THIS PAGE IS RUNNING. A version-free path in
  // history would hand a pinned player `latest` instead, mid-game.
  it("currentPagePath re-applies the page's own version prefix", () => {
    stubPage("openfront.io", "/v/5ccc50a7/game/dAbCd12345", "openfront.io");
    expect(currentPagePath("/w1/game/dAbCd12345?live")).toBe(
      "/v/5ccc50a7/w1/game/dAbCd12345?live",
    );
    expect(currentPagePath("/streamer-mode")).toBe("/v/5ccc50a7/streamer-mode");
  });

  it("currentPagePath leaves a version-free page alone", () => {
    stubPage("openfront.io", "/w1/game/dAbCd12345", "openfront.io");
    expect(currentPagePath("/game/dAbCd12345")).toBe("/game/dAbCd12345");
  });

  // The pin is a property of the BUNDLE, and the join flow moves the address
  // bar off it: updateJoinUrlForShare replaceStates to the version-free
  // share URL before the in-game `?live` entry is ever written. Reading the
  // live pathname there would write a version-free history entry, so F5
  // mid-game would hand a pinned player `latest`. capturePagePin() at boot
  // is what keeps the answer from moving with the address bar.
  it("keeps the pin after the share-URL rewrite drops the prefix", () => {
    stubPage("openfront.io", "/v/5ccc50a7/game/dAbCd12345", "openfront.io");
    capturePagePin();
    expect(isPinnedToAVersion()).toBe(true);

    // What history.replaceState(null, "", "/game/<id>") leaves behind.
    (window.location as unknown as { pathname: string }).pathname =
      "/game/dAbCd12345";

    expect(isPinnedToAVersion()).toBe(true);
    expect(currentPagePath("/w1/game/dAbCd12345?live")).toBe(
      "/v/5ccc50a7/w1/game/dAbCd12345?live",
    );
  });

  // The unknown-letter bounce (Main.redirectUnknownLetterToApex) goes to the
  // apex precisely because this page's routing knowledge is stale. Both
  // prefixes encode that stale knowledge: the worker is one deployment's,
  // and /v/<commit>/ pins the very version being left behind -- keeping it
  // would land back on the same shell with the same unknown letter.
  it("apexPathFor drops the worker and version prefixes", () => {
    expect(apexPathFor("/w1/game/dAbCd12345")).toBe("/game/dAbCd12345");
    expect(apexPathFor("/v/bfd5563a/game/dAbCd12345")).toBe("/game/dAbCd12345");
    expect(apexPathFor("/v/bfd5563a/w1/game/dAbCd12345")).toBe(
      "/game/dAbCd12345",
    );
    expect(apexPathFor("/game/dAbCd12345")).toBe("/game/dAbCd12345");
    expect(apexPathFor("/")).toBe("/");
  });
});
