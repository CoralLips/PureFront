import {
  AllPlayers,
  Difficulty,
  GameMapSize,
  GameType,
  Nation,
  PlayerType,
  Relation,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { NationAllianceBehavior } from "@openfront/engine/execution/nation/NationAllianceBehavior";
import {
  EMOJI_HANDSHAKE,
  NationEmojiBehavior,
  respondToEmoji,
} from "@openfront/engine/execution/nation/NationEmojiBehavior";
import { NationExecution } from "@openfront/engine/execution/NationExecution";
import { describe, expect, it, vi } from "vitest";
import { playerInfo, setup } from "./util/Setup";

async function neighbors(
  quickPlay: boolean,
  customAllianceDuration?: number,
  gameType = GameType.Singleplayer,
) {
  const game = await setup("plains", {
    difficulty: Difficulty.Easy,
    gameMapSize: GameMapSize.Compact,
    disabledUnits: Object.values(UnitType),
    customAllianceDuration,
    gameType,
  });
  game.config().quickPlay = quickPlay;
  const nation = game.addPlayer(playerInfo("nation", PlayerType.Nation));
  const human = game.addPlayer(playerInfo("human", PlayerType.Human));
  game.map().forEachTile((tile) => {
    (game.x(tile) < game.width() / 2 ? nation : human).conquer(tile);
  });
  return { game, nation, human };
}

describe("quick play diplomacy", () => {
  it.each([
    { quickPlay: true, duration: 0, gameType: GameType.Singleplayer },
    { quickPlay: true, duration: undefined, gameType: GameType.Singleplayer },
    { quickPlay: false, duration: 0, gameType: GameType.Singleplayer },
    { quickPlay: false, duration: 5, gameType: GameType.Singleplayer },
    { quickPlay: false, duration: undefined, gameType: GameType.Private },
  ])(
    "respects the mode and alliance settings ($gameType, quick=$quickPlay, duration=$duration)",
    async ({ quickPlay, duration, gameType }) => {
      const { game, nation, human } = await neighbors(
        quickPlay,
        duration,
        gameType,
      );
      // A nation's first timed emoji is eligible after tick zero.
      game.executeNextTick();
      const random = new PseudoRandom(46);
      // Make the nation willing to ally and send attack emojis every time.
      vi.spyOn(random, "chance").mockReturnValue(true);
      const emojis = new NationEmojiBehavior(random, game, nation);
      const alliances = new NationAllianceBehavior(
        random,
        game,
        nation,
        emojis,
      );
      const canAlly = !quickPlay && duration !== 0;
      expect(human.canSendAllianceRequest(nation)).toBe(canAlly);
      expect(human.canSendEmoji(nation)).toBe(!quickPlay);
      expect(human.canSendEmoji(AllPlayers)).toBe(!quickPlay);

      alliances.maybeSendAllianceRequests([human]);
      emojis.maybeSendAttackEmoji(human);
      emojis.sendEmoji(AllPlayers, EMOJI_HANDSHAKE);
      const requests = game.executeNextTick()[GameUpdateType.AllianceRequest];
      const messages = game.executeNextTick()[GameUpdateType.Emoji];
      expect(requests).toHaveLength(canAlly ? 1 : 0);
      expect(messages).toHaveLength(quickPlay ? 0 : 2);
      expect(human.incomingAllianceRequests()).toHaveLength(canAlly ? 1 : 0);
    },
  );

  it("does not queue casual emojis or let replies affect combat relations", async () => {
    const { game, nation, human } = await neighbors(true, 0);
    const random = new PseudoRandom(46);
    vi.spyOn(random, "chance").mockReturnValue(true);
    const queued = vi.spyOn(game, "addExecution");
    new NationEmojiBehavior(random, game, nation).maybeSendCasualEmoji();
    respondToEmoji(game, random, human, nation, "🤡");
    expect(queued).not.toHaveBeenCalled();
    expect(nation.relation(human)).toBe(Relation.Neutral);
  });

  it.each([true, false])(
    "keeps AI land attacks and only suppresses automatic embargoes in quick play (quick=%s)",
    async (quickPlay) => {
      const { game, nation, human } = await neighbors(quickPlay, 0);
      nation.setTroops(game.config().maxTroops(nation));
      human.setTroops(1_000);
      game.addExecution(
        new NationExecution("game", new Nation(undefined, nation.info())),
      );
      let embargoes = 0;
      const start = human.numTilesOwned();
      for (let i = 0; i < 3000 && human.numTilesOwned() === start; i++) {
        embargoes += game.executeNextTick()[GameUpdateType.EmbargoEvent].length;
      }
      expect(human.numTilesOwned()).toBeLessThan(start);
      expect(human.hasEmbargoAgainst(nation)).toBe(!quickPlay);
      expect(embargoes > 0).toBe(!quickPlay);
    },
  );
});
