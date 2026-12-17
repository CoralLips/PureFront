import { afterEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard } from "../../src/client/Utils";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
describe("HTTP LAN invitations", () => {
  it("copies through a user gesture when the secure Clipboard API is absent, restoring focus", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    const copy = vi.fn(() => {
      expect((document.activeElement as HTMLTextAreaElement).value).toBe(
        "http://192.168.1.2:9000/game/room",
      );
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: copy,
    });
    const success = vi.fn();
    await copyToClipboard("http://192.168.1.2:9000/game/room", success);
    expect(copy).toHaveBeenCalledWith("copy");
    expect(success).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(input);
    expect(document.querySelector("textarea")).toBeNull();
  });
  it("does not report successful copying after the browser refuses it", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    const success = vi.fn();
    await expect(copyToClipboard("link", success)).rejects.toThrow("refused");
    expect(success).not.toHaveBeenCalled();
    expect(document.querySelector("textarea")).toBeNull();
  });
});
