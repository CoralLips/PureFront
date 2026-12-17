import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FrameUploadTarget,
  uploadFrameData,
} from "../../../src/client/render/frame/Upload";
import { TerritoryPass } from "../../../src/client/render/gl/passes/TerritoryPass";
import { createRenderSettings } from "../../../src/client/render/gl/RenderSettings";
import { GameView } from "../../../src/client/view/GameView";
import {
  makeEmptyGu,
  makeGameView,
  stubConfig,
  stubTerrainMap,
  stubWorker,
} from "../../util/viewStubs";

function quickGame() {
  return new GameView(
    stubWorker(),
    stubConfig(),
    stubTerrainMap(3, 2),
    undefined,
    "tester",
    null,
    "quick",
    [],
    false,
    true,
  );
}

const density = new Uint8Array([0, 1, 128, 255, 192, 64]);

describe("quick-play troop density", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the last complete map until replaced, isolated by game and mode", () => {
    const game = quickGame();
    game.update(makeEmptyGu(1, { quickTroopDensity: density }));
    expect(game.frameData().quickTroopDensity).toBe(density);
    game.update(makeEmptyGu(2));
    game.update(makeEmptyGu(3, { quickTroopDensity: density.subarray(1) }));
    expect(game.frameData().quickTroopDensity).toBe(density);
    const next = new Uint8Array(6);
    game.update(makeEmptyGu(4, { quickTroopDensity: next }));
    expect(game.frameData().quickTroopDensity).toBe(next);
    expect(quickGame().frameData().quickTroopDensity).toBeUndefined();
    const classic = makeGameView({ width: 3, height: 2 });
    classic.update(makeEmptyGu(1, { quickTroopDensity: density }));
    expect(classic.frameData().quickTroopDensity).toBeUndefined();
  });

  it("updates without territory changes, skips duplicate uploads and reuses two textures", () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    const noop = () => {};
    const gl = new Proxy(
      {
        getProgramParameter: () => true,
        getShaderParameter: () => true,
        getUniformLocation: (_program: unknown, name: string) => name,
        createTexture: vi.fn(() => ({})),
        texImage2D: vi.fn(),
        texSubImage2D: vi.fn(),
        uniform3f: vi.fn(),
        deleteTexture: vi.fn(),
      },
      { get: (target, key) => Reflect.get(target, key) ?? noop },
    );
    const settings = createRenderSettings();
    const tex = {} as WebGLTexture;
    const pass = new TerritoryPass(
      gl as unknown as WebGL2RenderingContext,
      3,
      2,
      tex,
      tex,
      tex,
      tex,
      tex,
      tex,
      tex,
      settings,
    );
    const view = new Proxy(
      {
        updateQuickTroopDensity: (data: Uint8Array) =>
          pass.updateQuickTroopDensity(data),
      },
      { get: (target, key) => Reflect.get(target, key) ?? noop },
    ) as FrameUploadTarget;
    const game = quickGame();
    const draw = (tick: number, data?: Uint8Array) => {
      game.update(makeEmptyGu(tick, { quickTroopDensity: data }));
      uploadFrameData(view, game.frameData());
      pass.draw(new Float32Array(9));
    };
    draw(1);
    expect(gl.createTexture).not.toHaveBeenCalled();
    draw(2, density);
    expect(gl.texImage2D.mock.calls[0].slice(3, 5)).toEqual([3, 2]);
    expect(gl.texImage2D.mock.calls[0][8]).toBe(density);
    expect(gl.uniform3f.mock.lastCall?.slice(0, 2)).toEqual(["uTroopShade", 1]);
    draw(3);
    expect(gl.createTexture).toHaveBeenCalledTimes(1);
    draw(4, density.slice().reverse());
    time.mockReturnValue(settings.mapOverlay.quickTroopBlendMs / 2);
    draw(5);
    expect(gl.uniform3f.mock.lastCall?.slice(0, 2)).toEqual([
      "uTroopShade",
      0.5,
    ]);
    draw(6, density);
    expect(gl.createTexture).toHaveBeenCalledTimes(2);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D.mock.calls[0][8]).toBe(density);
    pass.dispose();
    expect(gl.deleteTexture).toHaveBeenCalledTimes(2);
  });
});
