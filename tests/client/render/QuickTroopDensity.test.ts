import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FrameUploadTarget,
  uploadFrameData,
} from "../../../src/client/render/frame/Upload";
import { TerritoryPass } from "../../../src/client/render/gl/passes/TerritoryPass";
import { applyQuickPlayVisualStyle } from "../../../src/client/render/gl/QuickPlayVisualStyle";
import { createRenderSettings } from "../../../src/client/render/gl/RenderSettings";
import territory from "../../../src/client/render/gl/shaders/map-overlay/territory.frag.glsl?raw";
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

// jsdom has no WebGL2. Check the actual GLSL sampling footprint here so a
// parallel CPU implementation cannot keep passing after a shader regression.
describe("quick-play troop density shader", () => {
  const kernel = territory
    .slice(
      territory.indexOf("float troopDensityAt("),
      territory.indexOf("void main("),
    )
    .replace(/\s+/g, " ");

  it("avoids 8x8 phase shifts and cannot reach across a 1px river", () => {
    expect(territory).toContain("ivec2 tc = ivec2(floor(vWorldPos))");
    expect(territory).toContain("density = smoothTroopDensity(tc, owner)");
    expect(kernel).not.toContain("vWorldPos");
    expect(kernel).toContain("ivec2 tap = tc + offsets[i]");
    const offsets = kernel.match(/ivec2\(-?\d+, -?\d+\)/g);
    expect(offsets?.sort()).toEqual([
      "ivec2(-1, 0)",
      "ivec2(0, -1)",
      "ivec2(0, 1)",
      "ivec2(1, 0)",
    ]);
    expect(kernel).toContain("lessThan(tap, ivec2(0))");
    expect(kernel).toContain("greaterThanEqual(tap, ivec2(uMapSize))");
    expect(kernel).toContain(
      "texelFetch(uTileTex, tap, 0).r & uint(OWNER_MASK)) != owner) continue",
    );
  });

  it("blends each valid tap before normalizing the interior fill", () => {
    expect(kernel).toContain(
      "if (cur == 0.0 || uTroopShade.x >= 1.0) return cur",
    );
    expect(kernel).toContain(
      "prev > 0.0 ? mix(prev, cur, uTroopShade.x) : cur",
    );
    expect(kernel).toContain("float center = troopDensityAt(tc)");
    expect(kernel).toContain("if (center == 0.0) return 0.0");
    expect(kernel).toContain("float sum = 0.5 * center; float weight = 0.5");
    expect(kernel).toContain(
      "float neighbor = troopDensityAt(tap); if (neighbor == 0.0) continue;",
    );
    expect(kernel).toContain("sum += 0.125 * neighbor; weight += 0.125");
    expect(kernel).toContain("return sum / weight");
    expect(kernel).not.toContain("uBorderTex");
    expect(territory).toMatch(
      /texelFetch\(uBorderTex, tc, 0\)\.r <= 0\.25\) \{\s*density = smoothTroopDensity/,
    );
  });
});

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

  function createPass() {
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
    applyQuickPlayVisualStyle(settings);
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
    return { gl, pass, settings, view };
  }

  it("updates without territory changes, skips duplicate uploads and reuses two textures", () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    const { gl, pass, settings, view } = createPass();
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

  it("coalesces snapshots and starts blending only at draw time", () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    const { gl, pass, settings } = createPass();
    const camera = new Float32Array(9);
    const middle = density.slice().reverse();
    const latest = new Uint8Array(6).fill(128);

    pass.updateQuickTroopDensity(middle);
    pass.updateQuickTroopDensity(density);
    expect(gl.createTexture).not.toHaveBeenCalled();
    pass.draw(camera);
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texImage2D.mock.calls[0][8]).toBe(density);
    pass.updateQuickTroopDensity(middle);
    pass.draw(camera);
    expect(gl.texImage2D).toHaveBeenCalledTimes(2);

    pass.updateQuickTroopDensity(density);
    pass.updateQuickTroopDensity(density.slice());
    pass.updateQuickTroopDensity(latest);
    expect(gl.texSubImage2D).not.toHaveBeenCalled();
    time.mockReturnValue(1000);
    pass.draw(camera);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D.mock.calls[0][8]).toBe(latest);
    expect(gl.uniform3f.mock.lastCall?.slice(0, 2)).toEqual(["uTroopShade", 0]);

    // A return to the displayed snapshot cancels any intervening update.
    pass.updateQuickTroopDensity(middle);
    pass.updateQuickTroopDensity(latest);
    time.mockReturnValue(1000 + settings.mapOverlay.quickTroopBlendMs / 2);
    pass.draw(camera);
    expect(gl.uniform3f.mock.lastCall?.[1]).toBe(0.5);
    pass.draw(camera);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.createTexture).toHaveBeenCalledTimes(2);
    pass.dispose();
  });

  it("drops pending density and avoids blending across full map resets", () => {
    const { gl, pass, settings } = createPass();
    const camera = new Float32Array(9);
    pass.updateQuickTroopDensity(density);
    pass.draw(camera);
    pass.updateQuickTroopDensity(density.slice().reverse());
    pass.setLiveRef(new Uint16Array(6));
    pass.draw(camera);
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D.mock.calls[0][8]).toBeInstanceOf(Uint16Array);
    expect(gl.uniform3f.mock.lastCall).toEqual(["uTroopShade", 1, 0, 0]);
    pass.updateQuickTroopDensity(density);
    pass.draw(camera);
    expect(gl.uniform3f.mock.lastCall).toEqual([
      "uTroopShade",
      1,
      settings.mapOverlay.quickTroopDarken,
      settings.mapOverlay.quickTroopLighten,
    ]);
    pass.updateQuickTroopDensity(density.slice());
    pass.dispose();
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.deleteTexture).toHaveBeenCalledTimes(2);
  });
});
