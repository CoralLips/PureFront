/**
 * Coverage for the EventsDisplay update handlers: the tick() dispatch loop
 * over updateMap, and the alliance/target/unit handlers' myPlayer guards.
 */

vi.mock("lit", () => ({
  html: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
  }),
  LitElement: class extends EventTarget {
    requestUpdate() {}
  },
}));

vi.mock("lit/decorators.js", () => ({
  customElement: () => (clazz: unknown) => clazz,
  state: () => () => {},
  property: () => () => {},
  query: () => () => {},
}));

vi.mock("lit/directive.js", () => ({}));
vi.mock("lit/directives/unsafe-html.js", () => ({
  unsafeHTML: (s: string) => s,
}));

vi.mock("../../../../src/client/Utils", () => ({
  // Include params in the output so descriptions are assertable.
  translateText: vi.fn((key: string, params?: Record<string, unknown>) => {
    const translations: Record<string, string> = {
      "unit_type.atom_bomb": "Atom Bomb",
      "unit_type.boat": "Boat",
    };
    const text = translations[key] ?? key;
    return params ? `${text} ${JSON.stringify(params)}` : text;
  }),
  getMessageTypeClasses: vi.fn(() => ""),
}));
vi.mock("@openfront/engine-lib/Format", () => ({
  renderNumber: vi.fn(),
  renderTroops: vi.fn((troops: number) => String(troops)),
}));

import { MessageType } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { EventBus } from "@openfront/shared/EventBus";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventsDisplay } from "../../../../src/client/hud/layers/EventsDisplay";
import { PlaySoundEffectEvent } from "../../../../src/client/sound/Sounds";
import { SendAllianceRequestIntentEvent } from "../../../../src/client/Transport";

interface Ed {
  events: { description: string; type: MessageType; focusID?: number }[];
  game: unknown;
  eventBus: unknown;
}

describe("EventsDisplay handlers", () => {
  let ed: EventsDisplay;
  let emit: ReturnType<typeof vi.fn>;
  const myPlayer = {
    id: () => "me",
    smallID: () => 1,
    displayName: () => "Me",
    isAlive: () => true,
    isFriendly: (p: { smallID: () => number }) => p.smallID() === 2,
  };
  const friend = {
    smallID: () => 2,
    displayName: () => "Friend",
    isAlive: () => true,
    isDisconnected: () => false,
    isTraitor: () => false,
  };
  const stranger = {
    smallID: () => 3,
    displayName: () => "Stranger",
    isAlive: () => true,
    isDisconnected: () => false,
    isTraitor: () => false,
  };
  const byID: Record<number, unknown> = { 1: myPlayer, 2: friend, 3: stranger };

  const events = () => (ed as unknown as Ed).events;
  let game: Record<string, unknown>;

  beforeEach(() => {
    ed = new EventsDisplay();
    emit = vi.fn();
    (ed as unknown as Ed).eventBus = { emit };
    game = {
      myPlayer: () => myPlayer,
      playerBySmallID: (id: number) => byID[id],
      unit: (id: number) => ({
        id,
        isActive: () => true,
        owner: () => stranger,
        troops: () => 5000,
      }),
      ticks: () => 0,
      inSpawnPhase: () => false,
      config: () => ({
        traitorDefenseDebuff: () => 0.5,
        traitorDuration: () => 25, // ticks -> floor(2.5) = 2 seconds
      }),
      updatesSinceLastTick: () => null,
    };
    (ed as unknown as Ed).game = game;
  });

  describe("tick", () => {
    it("keeps only land combat feedback addressed to me in quick play", () => {
      game.quickPlay = true;
      game.player = () => friend;
      const notice = (
        messageType: MessageType,
        message: string,
        playerID = 1,
      ) => ({ messageType, message, playerID });
      game.updatesSinceLastTick = () => ({
        [GameUpdateType.DisplayEvent]: [
          notice(
            MessageType.CONQUERED_PLAYER,
            "events_display.received_gold_from_conquest",
          ),
          notice(MessageType.ATTACK_REQUEST, "attack request"),
          notice(MessageType.ALLIANCE_REQUEST, "alliance request"),
          notice(MessageType.UNIT_DESTROYED, "unit destroyed"),
          notice(
            MessageType.ATTACK_FAILED,
            "events_display.no_boats_available",
          ),
          notice(MessageType.ATTACK_FAILED, "their attack", 2),
          notice(MessageType.ATTACK_FAILED, "attack failed"),
          notice(MessageType.ATTACK_CANCELLED, "retreat"),
        ],
        [GameUpdateType.DisplayChatEvent]: [
          { playerID: 1, isFrom: true, recipient: null },
        ],
        [GameUpdateType.AllianceRequestReply]: [
          { request: { requestorID: 1, recipientID: 2 }, accepted: true },
        ],
        [GameUpdateType.BrokeAlliance]: [{ traitorID: 1, betrayedID: 2 }],
        [GameUpdateType.AllianceExpired]: [{ player1ID: 1, player2ID: 2 }],
        [GameUpdateType.TargetPlayer]: [{ playerID: 2, targetID: 3 }],
        [GameUpdateType.Emoji]: [
          { emoji: { senderID: 2, recipientID: 1, message: "👍" } },
        ],
        [GameUpdateType.UnitIncoming]: [
          { playerID: 1, unitID: 7, message: "incoming" },
        ],
        [GameUpdateType.DonateEvent]: [
          { recipientId: "me", donationType: "gold", amount: 100n },
          { recipientId: "me", donationType: "troops", amount: 100n },
        ],
      });
      ed.tick();
      expect(events().map((event) => event.description)).toEqual([
        "attack failed",
        "retreat",
      ]);
      expect(emit).not.toHaveBeenCalled();
    });

    it("clears the old feed and skips alliance confirmations and timers on a quick restart", () => {
      const bus = new EventBus();
      ed.eventBus = bus;
      const request = new SendAllianceRequestIntentEvent(
        myPlayer as never,
        {
          ...friend,
          isRequestingAllianceWith: () => false,
        } as never,
      );
      ed.init();
      bus.emit(request);
      ed.tick();
      expect(events()[0].type).toBe(MessageType.ALLIANCE_REQUEST);

      game.quickPlay = true;
      game.myPlayer = () => ({
        ...myPlayer,
        isTraitor: () => true,
        getTraitorRemainingTicks: () => 20,
      });
      ed.init();
      expect(ed.render().values).toHaveLength(0);
      bus.emit(request);
      ed.tick();
      expect(events()).toHaveLength(0);
      expect(ed.render().values).toHaveLength(0);

      game.quickPlay = false;
      ed.init();
      bus.emit(request);
      expect(events()).toHaveLength(1);
    });

    it("dispatches queued updates through updateMap", () => {
      game.updatesSinceLastTick = () => ({
        [GameUpdateType.DisplayEvent]: [
          {
            type: GameUpdateType.DisplayEvent,
            message: "hello world",
            messageType: MessageType.ATTACK_FAILED,
            playerID: 1,
          },
        ],
        [GameUpdateType.UnitIncoming]: [
          {
            type: GameUpdateType.UnitIncoming,
            unitID: 7,
            message: "incoming!",
            messageType: MessageType.NUKE_INBOUND,
            playerID: 1,
          },
        ],
      });

      ed.tick();

      expect(events().map((e) => e.description)).toEqual([
        "hello world",
        "incoming!",
      ]);
    });

    it("adds nothing when there are no updates", () => {
      ed.tick();
      expect(events()).toHaveLength(0);
    });

    it("shows the panel after spawn and hides it when the player dies", () => {
      ed.tick();
      expect((ed as unknown as { _isVisible: boolean })._isVisible).toBe(true);

      game.myPlayer = () => ({ ...myPlayer, isAlive: () => false });
      ed.tick();
      expect((ed as unknown as { _isVisible: boolean })._isVisible).toBe(false);
      // render() must short-circuit to an empty template while hidden.
      const rendered = (
        ed as unknown as { render: () => { values: unknown[] } }
      ).render();
      expect(rendered.values).toHaveLength(0);
    });
  });

  describe("renderButton", () => {
    const renderButton = (options: Record<string, unknown>) =>
      (
        ed as unknown as {
          renderButton: (o: unknown) => {
            strings: string[];
            values: unknown[];
          };
        }
      ).renderButton(options);

    it("renders a button wired to the given click handler", () => {
      const onClick = vi.fn();
      const button = renderButton({
        content: "jump to player",
        onClick,
        className: "text-left",
        disabled: true,
      });

      expect(button.strings.join("")).toContain("<button");
      expect(button.values).toContain("jump to player");
      expect(button.values).toContain("text-left");
      const handler = button.values.find((v) => typeof v === "function") as
        | (() => void)
        | undefined;
      expect(handler).toBe(onClick);
    });

    it("renders nothing when hidden", () => {
      const button = renderButton({ content: "invisible", hidden: true });
      expect(button.values).toHaveLength(0);
      expect(button.strings.join("")).toBe("");
    });
  });

  describe("onAllianceRequestReplyEvent", () => {
    const reply = (requestorID: number, accepted: boolean) => ({
      type: GameUpdateType.AllianceRequestReply,
      request: { requestorID, recipientID: 2, createdAt: 0 },
      accepted,
    });

    it("shows the reply to my own request", () => {
      ed.onAllianceRequestReplyEvent(reply(1, true) as never);
      expect(events()).toHaveLength(1);
      expect(events()[0].type).toBe(MessageType.ALLIANCE_ACCEPTED);
      expect(events()[0].focusID).toBe(2);
      expect(events()[0].description).toContain("Friend");
    });

    it("ignores replies to other players' requests", () => {
      ed.onAllianceRequestReplyEvent(reply(3, true) as never);
      expect(events()).toHaveLength(0);
    });
  });

  describe("onBrokeAllianceEvent", () => {
    it("shows the betrayal malus and duration when I am the traitor", () => {
      ed.onBrokeAllianceEvent({
        type: GameUpdateType.BrokeAlliance,
        traitorID: 1,
        betrayedID: 2,
        allianceID: 0,
      } as never);

      expect(events()).toHaveLength(1);
      expect(events()[0].type).toBe(MessageType.ALLIANCE_BROKEN);
      // malus = (1 - 0.5) * 100; duration = floor(25 * 0.1) = 2 -> plural text
      expect(events()[0].description).toContain('"malusPercent":50');
      expect(events()[0].description).toContain(
        "events_display.duration_seconds_plural",
      );
      expect(events()[0].description).toContain(String.raw`\"seconds\":2`);
      expect(emit).toHaveBeenCalledWith(expect.any(PlaySoundEffectEvent));
    });

    it("shows nothing for a betrayal between other players", () => {
      ed.onBrokeAllianceEvent({
        type: GameUpdateType.BrokeAlliance,
        traitorID: 3,
        betrayedID: 2,
        allianceID: 0,
      } as never);
      expect(events()).toHaveLength(0);
    });
  });

  describe("onAllianceExpiredEvent", () => {
    it("shows the expiry when I am one of the parties", () => {
      ed.onAllianceExpiredEvent({
        type: GameUpdateType.AllianceExpired,
        player1ID: 1,
        player2ID: 2,
      } as never);

      expect(events()).toHaveLength(1);
      expect(events()[0].type).toBe(MessageType.ALLIANCE_EXPIRED);
      expect(events()[0].focusID).toBe(2);
      expect(events()[0].description).toContain("Friend");
    });

    it("ignores expiries between other players", () => {
      ed.onAllianceExpiredEvent({
        type: GameUpdateType.AllianceExpired,
        player1ID: 2,
        player2ID: 3,
      } as never);
      expect(events()).toHaveLength(0);
    });
  });

  describe("onTargetPlayerEvent", () => {
    it("shows an ally's attack request", () => {
      ed.onTargetPlayerEvent({
        type: GameUpdateType.TargetPlayer,
        playerID: 2,
        targetID: 3,
      } as never);

      expect(events()).toHaveLength(1);
      expect(events()[0].type).toBe(MessageType.ATTACK_REQUEST);
      expect(events()[0].focusID).toBe(3);
      expect(events()[0].description).toContain("Friend");
      expect(events()[0].description).toContain("Stranger");
    });

    it("ignores requests from non-friendly players", () => {
      ed.onTargetPlayerEvent({
        type: GameUpdateType.TargetPlayer,
        playerID: 3,
        targetID: 2,
      } as never);
      expect(events()).toHaveLength(0);
    });
  });

  describe("onUnitIncomingEvent", () => {
    const incoming = (
      playerID: number,
      message = "nuke inbound",
      messageType = MessageType.NUKE_INBOUND,
    ) => ({
      type: GameUpdateType.UnitIncoming,
      unitID: 7,
      message,
      messageType,
      playerID,
    });

    it("shows incoming-unit warnings addressed to me", () => {
      ed.onUnitIncomingEvent(incoming(1) as never);
      expect(events()).toHaveLength(1);
      expect(events()[0].description).toBe("nuke inbound");
      expect(events()[0].type).toBe(MessageType.NUKE_INBOUND);
    });

    it("ignores warnings addressed to other players", () => {
      ed.onUnitIncomingEvent(incoming(2) as never);
      expect(events()).toHaveLength(0);
    });

    it("translates incoming-unit keys with the owner's display name and troops", () => {
      ed.onUnitIncomingEvent(
        incoming(1, "events_display.atom_bomb_inbound") as never,
      );
      ed.onUnitIncomingEvent(
        incoming(
          1,
          "events_display.hydrogen_bomb_inbound",
          MessageType.HYDROGEN_BOMB_INBOUND,
        ) as never,
      );
      ed.onUnitIncomingEvent(
        incoming(
          1,
          "events_display.mirv_inbound",
          MessageType.MIRV_INBOUND,
        ) as never,
      );
      ed.onUnitIncomingEvent(
        incoming(
          1,
          "events_display.naval_invasion_inbound",
          MessageType.NAVAL_INVASION_INBOUND,
        ) as never,
      );

      expect(events().map((event) => event.description)).toEqual([
        'events_display.atom_bomb_inbound {"name":"Stranger"}',
        'events_display.hydrogen_bomb_inbound {"name":"Stranger"}',
        'events_display.mirv_inbound {"name":"Stranger"}',
        'events_display.naval_invasion_inbound {"name":"Stranger","troops":"5000"}',
      ]);
    });
  });

  describe("onDisplayMessageEvent", () => {
    it("translates unit names in event parameters", () => {
      ed.onDisplayMessageEvent({
        type: GameUpdateType.DisplayEvent,
        message: "events_display.unit_destroyed",
        messageType: MessageType.UNIT_DESTROYED,
        playerID: 1,
        params: { unit: "unit_type.boat" },
      });
      ed.onDisplayMessageEvent({
        type: GameUpdateType.DisplayEvent,
        message: "events_display.missile_intercepted",
        messageType: MessageType.SAM_HIT,
        playerID: 1,
        params: { unit: "unit_type.atom_bomb" },
      });

      expect(events().map((event) => event.description)).toEqual([
        'events_display.unit_destroyed {"unit":"Boat"}',
        'events_display.missile_intercepted {"unit":"Atom Bomb"}',
      ]);
    });
  });
});
