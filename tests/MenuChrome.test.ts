// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  hideMenuChrome,
  menuChromeIsTornDown,
  restoreMenuChrome,
} from "../src/client/MenuChrome";

afterEach(() => {
  document.body.classList.remove("in-game");
  restoreMenuChrome();
});

describe("menuChromeIsTornDown", () => {
  it("is false at the menu, so a pre-start leave restores nothing", () => {
    expect(menuChromeIsTornDown()).toBe(false);
  });

  it("is true as soon as the chrome is hidden", () => {
    hideMenuChrome();

    expect(menuChromeIsTornDown()).toBe(true);
  });

  // The regression. The teardown has happened; the in-game signal has not
  // been set and will not be until the join resolves. Restore must still fire.
  it("is true during the prestart->start window, before any in-game signal", () => {
    hideMenuChrome();
    expect(document.body.classList.contains("in-game")).toBe(false);

    expect(menuChromeIsTornDown()).toBe(true);
  });

  it("is false again once the chrome has been restored", () => {
    hideMenuChrome();
    restoreMenuChrome();

    expect(menuChromeIsTornDown()).toBe(false);
  });

  // Deliberately independent of the body class, so the two cannot drift.
  it("does not consult the in-game class", () => {
    document.body.classList.add("in-game");

    expect(menuChromeIsTornDown()).toBe(false);
  });
});
