// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getApiBase } from "../../src/client/ApiBase";
import { getPlayToken, userAuth } from "../../src/client/Auth";
import { ClientEnv } from "../../src/client/ClientEnv";
import { isLanMode } from "../../src/client/LanMode";
import {
  ensureServerList,
  resetServerList,
  startServerListPolling,
  backendUnreachableConfirmed,
} from "../../src/client/ServerList";

const original = window.BOOTSTRAP_CONFIG;
beforeEach(() => {
  window.BOOTSTRAP_CONFIG = {
    gameEnv: "dev",
    turnstileSiteKey: "test",
    jwtAudience: "localhost",
    gitCommit: "DEV",
    instanceId: "DEV",
    cluster: { a: { host: "localhost", numWorkers: 2 } },
    instanceLetter: "a",
    lanMode: true,
    lanOrigins: ["http://192.168.1.2:9000"],
  };
  localStorage.clear();
  ClientEnv.reset();
  resetServerList();
});
afterEach(() => {
  window.BOOTSTRAP_CONFIG = original;
  ClientEnv.reset();
  resetServerList();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("LAN guest connection", () => {
  it("opens play sessions without waiting on account or server-list infrastructure", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("Internet unavailable");
    });
    vi.stubGlobal("fetch", fetchMock);
    startServerListPolling();
    expect(await ensureServerList()).toBe("fallback");
    expect(await userAuth()).toBe(false);
    const token = await getPlayToken();
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(await getPlayToken()).toBe(token);
    expect(backendUnreachableConfirmed()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    localStorage.clear();
    expect(await getPlayToken()).not.toBe(token);
  });
  it("uses the page host for game requests and a reachable address for host invitations", () => {
    expect(ClientEnv.serverHttpBase()).toBe(window.location.origin);
    expect(ClientEnv.shareOrigin()).toBe("http://192.168.1.2:9000");
    expect(getApiBase()).toBe(`${window.location.origin}/lan-api`);
  });
  it("leaves normal mode opt-in only through host configuration", () => {
    window.BOOTSTRAP_CONFIG!.lanMode = false;
    expect(isLanMode()).toBe(false);
    expect(getApiBase()).toBe("http://localhost:8787");
  });
});
