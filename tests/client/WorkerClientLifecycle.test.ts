import type { GameStartInfo } from "@openfront/engine-api/Schemas";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkerClient } from "../../src/client/WorkerClient";

const mocks = vi.hoisted(() => ({ create: vi.fn(), loadMap: vi.fn() }));
vi.mock("@openfront/engine/worker/Worker.worker?worker&inline", () => ({
  default: class {
    constructor() {
      return mocks.create();
    }
  },
}));
vi.mock("../../src/client/TerrainMapFileLoader", () => ({
  loadQuickMapFiles: mocks.loadMap,
  terrainMapFileLoader: {},
}));

class GameWorker extends EventTarget {
  postMessage = vi.fn();
  terminate = vi.fn();

  answer(type: "initialized" | "init_error") {
    const { id } = this.postMessage.mock.calls[0][0];
    this.dispatchEvent(
      new MessageEvent("message", { data: { type, id, error: "bad map" } }),
    );
  }
}

const newClient = () =>
  new WorkerClient({ config: {} } as GameStartInfo, undefined, undefined, true);
let worker: GameWorker;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  worker = new GameWorker();
  mocks.create.mockReturnValue(worker);
  mocks.loadMap.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("terminates a worker arriving after an immediate exit without posting init", async () => {
  const client = newClient();
  const result = client.initialize().catch((error) => error);
  client.cleanup();
  await vi.dynamicImportSettled();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(worker.postMessage).not.toHaveBeenCalled();
  expect(await result).toMatchObject({ name: "AbortError" });
  expect(vi.getTimerCount()).toBe(0);
});

it("releases a worker while its map is loading and ignores the old load after a new game starts", async () => {
  let finish!: () => void;
  mocks.loadMap.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const oldClient = newClient();
  const result = oldClient.initialize().catch((error) => error);
  await vi.dynamicImportSettled();
  expect(mocks.create).toHaveBeenCalledOnce();
  oldClient.cleanup();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(await result).toMatchObject({ name: "AbortError" });

  const nextWorker = new GameWorker();
  mocks.create.mockReturnValue(nextWorker);
  const next = newClient();
  const ready = next.initialize();
  await vi.dynamicImportSettled();
  nextWorker.answer("initialized");
  await ready;
  finish();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(worker.postMessage).not.toHaveBeenCalled();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(nextWorker.terminate).not.toHaveBeenCalled();
  next.cleanup();
});

it("cancels a pending init, clears its timeout and ignores stale acknowledgements", async () => {
  const client = newClient();
  const result = client.initialize().catch((error) => error);
  await vi.dynamicImportSettled();
  expect(worker.postMessage).toHaveBeenCalledOnce();
  client.cleanup();
  client.cleanup();
  worker.answer("initialized");
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(await result).toMatchObject({ name: "AbortError" });
  expect(vi.getTimerCount()).toBe(0);
  expect(() => client.start(vi.fn())).toThrow();
});

it("reports a failed worker import even when the map is still pending", async () => {
  let failMap!: (reason: Error) => void;
  mocks.loadMap.mockReturnValueOnce(
    new Promise((_, reject) => {
      failMap = reject;
    }),
  );
  mocks.create.mockImplementationOnce(() => {
    throw new Error("creation failed");
  });
  const client = newClient();
  await expect(client.initialize()).rejects.toThrow("creation failed");
  failMap(new Error("late map error"));
  await vi.advanceTimersByTimeAsync(0);
  expect(worker.postMessage).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not replace a live initialization or revive a disposed client", async () => {
  const client = newClient();
  const ready = client.initialize();
  await expect(client.initialize()).rejects.toThrow();
  await vi.dynamicImportSettled();
  worker.answer("initialized");
  await ready;
  client.cleanup();
  await expect(client.initialize()).rejects.toThrow();
  expect(mocks.create).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("clears the timer on success and cannot send turns after cleanup", async () => {
  const client = newClient();
  const ready = client.initialize();
  await vi.dynamicImportSettled();
  worker.answer("initialized");
  await ready;
  expect(vi.getTimerCount()).toBe(0);
  client.cleanup();
  expect(() => client.sendTurn({ turnNumber: 0, intents: [] })).toThrow();
});

it.each(["init_error", "worker error", "timeout", "postMessage"])(
  "clears the timer and releases the worker on %s",
  async (failure) => {
    if (failure === "postMessage") {
      worker.postMessage.mockImplementation(() => {
        throw new Error("postMessage");
      });
    }
    const client = newClient();
    const result = client.initialize().catch((error) => error);
    await vi.dynamicImportSettled();
    if (failure === "init_error") worker.answer("init_error");
    if (failure === "worker error") {
      worker.dispatchEvent(new ErrorEvent("error", { message: failure }));
    }
    if (failure === "timeout") await vi.advanceTimersByTimeAsync(60_000);
    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(
      failure === "init_error" ? "bad map" : failure,
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(worker.terminate).toHaveBeenCalledOnce();
    client.cleanup();
    expect(worker.terminate).toHaveBeenCalledOnce();
  },
);
