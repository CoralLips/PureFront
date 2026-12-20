import {
  GUARD_FULL_SAMPLES,
  GUARD_SAMPLE_MS,
} from "@openfront/engine-api/game/QuickGuard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickGuardStroke } from "../../src/client/QuickGuardStroke";

describe("QuickGuardStroke", () => {
  const tileAt = (x: number) => (x >= 0 && x < 100 ? x : null);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("samples the latest tile and breaks the line even on a brief exit between samples", () => {
    const paint = vi.fn();
    const stroke = new QuickGuardStroke({ tileAt, paint }, 0, 20, 0);
    stroke.move(10, 20);
    stroke.move(20, 20);
    expect(paint).toHaveBeenCalledExactlyOnceWith(0, "start");
    vi.advanceTimersByTime(GUARD_SAMPLE_MS);
    stroke.move(101, 20);
    stroke.move(40, 20);
    vi.advanceTimersByTime(GUARD_SAMPLE_MS);
    stroke.move(101, 20);
    vi.advanceTimersByTime(5 * GUARD_SAMPLE_MS);
    stroke.finish(55, 20);
    vi.advanceTimersByTime(GUARD_SAMPLE_MS);
    expect(paint.mock.calls).toEqual([
      [0, "start"],
      [20, "move"],
      [40, "resume"],
      [55, "resume"],
    ]);
  });

  it("rechecks stationary ownership and never duplicates the last sample on release", () => {
    let owned = true;
    const paint = vi.fn();
    const map = { tileAt: () => (owned ? 0 : null), paint };
    const stroke = new QuickGuardStroke(map, 0, 20, 0);
    owned = false;
    vi.advanceTimersByTime(5 * GUARD_SAMPLE_MS);
    owned = true;
    vi.advanceTimersByTime(GUARD_SAMPLE_MS);
    stroke.finish(0, 20);
    expect(paint.mock.calls).toEqual([
      [0, "start"],
      [0, "resume"],
    ]);
  });

  it("renews a fully charged stationary stroke once per second and resumes sampling on movement", () => {
    const paint = vi.fn();
    const stroke = new QuickGuardStroke({ tileAt, paint }, 0, 20, 0);
    vi.advanceTimersByTime((GUARD_FULL_SAMPLES - 1) * GUARD_SAMPLE_MS);
    expect(stroke.chargeRatio).toBe(1);
    vi.advanceTimersByTime(999);
    expect(paint).toHaveBeenCalledTimes(GUARD_FULL_SAMPLES);
    vi.advanceTimersByTime(1);
    expect(paint).toHaveBeenCalledTimes(GUARD_FULL_SAMPLES + 1);
    stroke.move(50, 20);
    vi.advanceTimersByTime(GUARD_SAMPLE_MS);
    expect(paint).toHaveBeenLastCalledWith(50, "move");
    stroke.cancel();
  });

  it("flushes an unsampled endpoint on finish but discards it on cancel", () => {
    const paint = vi.fn();
    const map = { tileAt, paint };
    const finished = new QuickGuardStroke(map, 10, 20, 10, "quick");
    finished.move(35, 20);
    vi.advanceTimersByTime(GUARD_SAMPLE_MS);
    finished.finish(50, 20);
    const cancelled = new QuickGuardStroke(map, 60, 20, 60);
    cancelled.move(70, 20);
    cancelled.cancel();
    vi.advanceTimersByTime(1000);
    expect(paint.mock.calls).toEqual([
      [10, "quick"],
      [35, "move"],
      [50, "move"],
      [60, "start"],
    ]);
  });
});
