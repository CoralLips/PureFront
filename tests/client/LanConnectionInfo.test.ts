import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { translations, copy } = vi.hoisted(() => ({
  translations: new Map<string, string>(),
  copy: vi.fn(async (_text: string) => {}),
}));
vi.mock("../../src/client/Utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/client/Utils")>()),
  translateText: (key: string) => translations.get(key) ?? key,
  copyToClipboard: copy,
  showToast: vi.fn(),
}));

import type { CopyButton } from "../../src/client/components/CopyButton";
import { LanConnectionInfo } from "../../src/client/components/LanConnectionInfo";

const originalBootstrap = window.BOOTSTRAP_CONFIG;
let element: LanConnectionInfo;

beforeEach(() => {
  translations.clear();
  translations.set("lan.title", "局域网联机");
  translations.set("common.click_to_copy", "复制");
  translations.set("lan.no_address", "未找到网络地址");
  copy.mockClear();
  vi.stubGlobal("location", new URL("http://localhost:9000/"));
  window.BOOTSTRAP_CONFIG = {
    ...originalBootstrap,
    lanOrigins: ["http://192.168.1.2:9000"],
  };
});

afterEach(() => {
  element?.remove();
  window.BOOTSTRAP_CONFIG = originalBootstrap;
  vi.unstubAllGlobals();
});

async function mount() {
  element = new LanConnectionInfo();
  document.body.append(element);
  await element.updateComplete;
  await Promise.all(
    [...element.querySelectorAll<CopyButton>("copy-button")].map(
      (button) => button.updateComplete,
    ),
  );
}

describe("compact LAN invitation address", () => {
  it("renders the host-provided address and copy action in one row", async () => {
    await mount();
    expect(element.querySelectorAll("[data-lan-address-row]")).toHaveLength(1);
    const row = element.querySelector("[data-lan-address-row]")!;
    expect(row.textContent).toContain("局域网联机");
    expect(row.querySelector("code")?.textContent).toBe(
      "http://192.168.1.2:9000/?classic",
    );
    expect(row.querySelector<CopyButton>("copy-button")?.compact).toBe(true);
    expect(element.querySelector("h2, p")).toBeNull();
    expect(element.textContent).not.toContain("lan.invite");
  });

  it("keeps each adapter available without repeating a large card", async () => {
    window.BOOTSTRAP_CONFIG!.lanOrigins = [
      "http://192.168.1.2:9000",
      "http://10.0.0.2:9000",
    ];
    await mount();
    expect(element.querySelectorAll("[data-lan-address-row]")).toHaveLength(2);
    expect(
      [...element.querySelectorAll<CopyButton>("copy-button")].map(
        (button) => button.copyText,
      ),
    ).toEqual(
      window.BOOTSTRAP_CONFIG!.lanOrigins!.map(
        (origin) => origin + "/?classic",
      ),
    );
  });

  it("uses the reached server origin for a friend's page", async () => {
    vi.stubGlobal("location", new URL("http://192.168.1.2:9000/game/example"));
    window.BOOTSTRAP_CONFIG!.lanOrigins = ["http://10.0.0.2:9000"];
    await mount();
    expect(element.querySelector("code")?.textContent).toBe(
      "http://192.168.1.2:9000/?classic",
    );
  });

  it("copies the entire address even when its display is truncated", async () => {
    const address =
      "http://a-long-server-address-for-a-narrow-screen.example:9000";
    window.BOOTSTRAP_CONFIG!.lanOrigins = [address];
    await mount();
    const code = element.querySelector("code")!;
    expect(code.classList.contains("truncate")).toBe(true);
    expect(code.title).toBe(address + "/?classic");
    element.querySelector("button")!.click();
    await vi.waitFor(() =>
      expect(copy).toHaveBeenCalledWith(address + "/?classic"),
    );
  });

  it("keeps the no-address guidance without a disabled copy action", async () => {
    window.BOOTSTRAP_CONFIG!.lanOrigins = [];
    await mount();
    expect(element.textContent).toContain("未找到网络地址");
    expect(element.querySelector("copy-button")).toBeNull();
    expect(element.querySelector("h2, p")).toBeNull();
  });

  it("does not flash untranslated labels before translations load", async () => {
    translations.clear();
    await mount();
    expect(element.querySelector("[data-lan-info]")).toBeNull();
    expect(element.textContent).not.toContain("lan.title");
  });
});
