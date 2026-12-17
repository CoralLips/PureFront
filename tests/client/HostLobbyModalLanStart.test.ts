import type { ClientInfo } from "@openfront/shared/WireSchemas";
import { render, type TemplateResult } from "lit";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/client/DesktopPresence", () => ({
  desktopPresence: {
    isAvailable: vi.fn(() => false),
    openInviteDialog: vi.fn(async () => true),
    set: vi.fn(),
    consumePendingInvite: vi.fn(async () => null),
    subscribeInvites: vi.fn(() => () => undefined),
  },
}));

import "../../src/client/components/baseComponents/Button";
import type { OButton } from "../../src/client/components/baseComponents/Button";
import { HostLobbyModal } from "../../src/client/HostLobbyModal";

const original = window.BOOTSTRAP_CONFIG;
afterEach(() => {
  window.BOOTSTRAP_CONFIG = original;
});

async function startButton(lanMode: boolean, players: number, spectators = 0) {
  window.BOOTSTRAP_CONFIG = { ...original, lanMode } as NonNullable<
    typeof window.BOOTSTRAP_CONFIG
  >;
  const modal = new HostLobbyModal();
  const state = modal as unknown as {
    clients: ClientInfo[];
    playerLimit: boolean;
    playerLimitValue: number;
    renderBody(): TemplateResult;
  };
  state.clients = Array.from({ length: players + spectators }, (_, i) => ({
    clientID: `test000${i}`,
    username: `Player ${i}`,
    clanTag: null,
    spectator: i >= players,
  }));
  state.playerLimit = true;
  state.playerLimitValue = 30;
  const container = document.createElement("div");
  render(state.renderBody(), container);
  const button = container.querySelector<OButton>(
    'o-button[width="block"][size="lg"]',
  )!;
  document.body.append(button);
  await button.updateComplete;
  return button;
}

describe("host start button by mode", () => {
  it("lets a single LAN player start without filling the player limit", async () => {
    const button = await startButton(true, 1);
    expect(button.disable).toBe(false);
    expect(button.querySelector("button")?.disabled).toBe(false);
  });

  it("also lets two LAN players start below the player limit", async () => {
    expect((await startButton(true, 2)).disable).toBe(false);
  });

  it("does not count spectators as a playable LAN participant", async () => {
    expect((await startButton(true, 0, 2)).disable).toBe(true);
  });

  it("preserves the normal multiplayer minimum of two", async () => {
    expect((await startButton(false, 1)).disable).toBe(true);
    expect((await startButton(false, 2)).disable).toBe(false);
  });
});
