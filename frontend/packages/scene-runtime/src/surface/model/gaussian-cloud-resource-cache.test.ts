import { Object3D } from "three";
import { describe, expect, it, vi } from "vitest";

import { GaussianCloudResourceCache } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-resource-cache";
import type {
  GaussianCloudInstance,
  GaussianRenderingBackend,
} from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import { SceneModelSourceCache } from "./scene-model-source-cache";

const source = { kind: "url", url: "/cloud.ply" } as const;

function createInstance(): GaussianCloudInstance {
  return {
    bounds: null,
    dispose: vi.fn(),
    getHit: vi.fn(),
    setInteractionState: vi.fn(),
    object: new Object3D(),
  };
}

function createBackend(
  instance: GaussianCloudInstance,
): GaussianRenderingBackend {
  return {
    container: null,
    createCloud: vi.fn().mockResolvedValue(instance),
    createHighlightVolume: vi.fn(),
    dispose: vi.fn(),
    invalidate: vi.fn(),
  };
}

describe("GaussianCloudResourceCache", () => {
  it("retains one source across distinct renderer placements and isolates GPU disposal", async () => {
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    const sources = new SceneModelSourceCache();
    const backend = createBackend(createInstance());
    const cache = new GaussianCloudResourceCache(backend);
    const decoded: number[] = [];
    vi.mocked(backend.createCloud).mockImplementation(async (source) => {
      if (source.kind !== "buffer") throw new Error("Expected cached bytes");
      const copy = structuredClone(source.buffer, {
        transfer: [source.buffer],
      });
      decoded.push(new Uint8Array(copy)[0]);
      return createInstance();
    });
    const acquire = (placement: string, url = "/cloud.ply") =>
      cache.acquire(
        { kind: "url", url, format: "ply" },
        {},
        placement,
        undefined,
        undefined,
        sources,
        "file",
      );
    try {
      const first = acquire("left");
      const second = acquire("right");
      expect(fetch).toHaveBeenCalledOnce();
      response.resolve(new Response(Uint8Array.of(42)));
      const [left, right] = await Promise.all([first.promise, second.promise]);
      expect(left.object).not.toBe(right.object);
      first.release();
      await vi.waitFor(() => expect(left.dispose).toHaveBeenCalledOnce());
      expect(right.dispose).not.toHaveBeenCalled();
      second.release();
      await vi.waitFor(() => expect(right.dispose).toHaveBeenCalledOnce());
      const returned = acquire("restored", "/cloud.ply?another-lease");
      await returned.promise;
      returned.release();
      expect(decoded).toEqual([42, 42, 42]);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      sources.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("accepts a current URL on a reused resource but never decodes its late retry after authority retires", async () => {
    const expired = Promise.withResolvers<Response>();
    const renewed = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(expired.promise)
      .mockReturnValueOnce(renewed.promise);
    vi.stubGlobal("fetch", fetch);
    const sources = new SceneModelSourceCache();
    const backend = createBackend(createInstance());
    const cache = new GaussianCloudResourceCache(backend);
    const acquire = (url: string) =>
      cache.acquire(
        { ...source, url },
        {},
        "placement",
        undefined,
        undefined,
        sources,
        "file",
      );
    try {
      const a = acquire("/a");
      const b = acquire("/b");
      a.release();
      expect(a.promise).toBe(b.promise);
      expired.resolve(new Response(null, { status: 403 }));
      await vi.waitFor(() =>
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/a", "/b"]),
      );
      const retired = expect(b.promise).rejects.toMatchObject({
        name: "AbortError",
      });
      sources.dispose();
      expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
      renewed.resolve(new Response(Uint8Array.of(42)));
      await retired;
      expect(backend.createCloud).not.toHaveBeenCalled();
      b.release();
    } finally {
      sources.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("shares a cloud creation between matching consumers", () => {
    const instance = createInstance();
    const backend = createBackend(instance);
    const cache = new GaussianCloudResourceCache(backend);

    const first = cache.acquire(source, { name: "Cloud" });
    const second = cache.acquire({ ...source }, { name: "Cloud" });

    expect(first.promise).toBe(second.promise);
    expect(backend.createCloud).toHaveBeenCalledOnce();
  });

  it("transfers a placement preview to a project cloud without reloading", async () => {
    const instance = createInstance();
    const backend = createBackend(instance);
    const cache = new GaussianCloudResourceCache(backend);

    const preview = cache.acquire(source, { name: "preview" }, "placement-1");
    const project = cache.acquire(
      { kind: "url", url: "/cloud.ply?fresh-signed-url" },
      { name: "project-cloud" },
      "placement-1",
    );
    expect(project.promise).toBe(preview.promise);
    expect(backend.createCloud).toHaveBeenCalledOnce();

    preview.release();
    await Promise.resolve();
    expect(instance.dispose).not.toHaveBeenCalled();
    project.release();
    await project.promise;
    await Promise.resolve();
    expect(instance.dispose).toHaveBeenCalledOnce();
  });

  it("does not reuse an opaque URL with a different format hint", () => {
    const backend = createBackend(createInstance());
    const cache = new GaussianCloudResourceCache(backend);
    const first = cache.acquire({
      kind: "url",
      url: "/content",
      format: "ply",
    });
    const second = cache.acquire({
      kind: "url",
      url: "/content",
      format: "sog",
    });
    expect(first.promise).not.toBe(second.promise);
    expect(backend.createCloud).toHaveBeenCalledTimes(2);
    first.release();
    second.release();
  });

  it("keeps separate instances for two clouds using the same asset", () => {
    const backend = createBackend(createInstance());
    const cache = new GaussianCloudResourceCache(backend);

    const first = cache.acquire(source, { name: "cloud-a" }, "placement-a");
    const second = cache.acquire(source, { name: "cloud-b" }, "placement-b");

    expect(first.promise).not.toBe(second.promise);
    expect(backend.createCloud).toHaveBeenCalledTimes(2);
    first.release();
    second.release();
  });

  it("keeps the cloud alive when Strict Mode immediately reacquires it", async () => {
    const instance = createInstance();
    const backend = createBackend(instance);
    const cache = new GaussianCloudResourceCache(backend);

    const first = cache.acquire(source);
    first.release();
    const second = cache.acquire(source);
    await Promise.resolve();

    expect(second.promise).toBe(first.promise);
    expect(instance.dispose).not.toHaveBeenCalled();
    expect(backend.createCloud).toHaveBeenCalledOnce();
  });

  it("disposes the cloud after its final consumer releases it", async () => {
    const instance = createInstance();
    const cache = new GaussianCloudResourceCache(createBackend(instance));

    const lease = cache.acquire(source);
    lease.release();
    await Promise.resolve();
    await lease.promise;

    expect(instance.dispose).toHaveBeenCalledOnce();
  });

  it("retries creation after a rejected request", async () => {
    const instance = createInstance();
    const backend = createBackend(instance);
    vi.mocked(backend.createCloud)
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce(instance);
    const cache = new GaussianCloudResourceCache(backend);

    const first = cache.acquire(source);
    await expect(first.promise).rejects.toThrow("failed");
    const second = cache.acquire(source);

    await expect(second.promise).resolves.toBe(instance);
    expect(backend.createCloud).toHaveBeenCalledTimes(2);
  });
});

it("shares progress, replays it on preview handoff, and aborts only after the final owner releases", async () => {
  const backend = createBackend(createInstance());
  let report!: NonNullable<
    import("@camera-path/scene-runtime/surface/model/gaussian-rendering-backend").GaussianCloudOptions["onProgress"]
  >;
  let signal!: AbortSignal;
  vi.mocked(backend.createCloud).mockImplementation((_source, options) => {
    report = options!.onProgress!;
    signal = options!.signal!;
    return new Promise(() => {});
  });
  const cache = new GaussianCloudResourceCache(backend);
  const preview = cache.acquire(source, {}, "same-resource");
  const previewProgress = vi.fn();
  const unsubscribe = preview.subscribeProgress(previewProgress);
  const update = {
    fraction: 0.45,
    loadedBytes: 5,
    totalBytes: 10,
    phase: "download" as const,
  };
  report(update);
  const saved = cache.acquire(source, {}, "same-resource");
  const savedProgress = vi.fn();
  saved.subscribeProgress(savedProgress);
  expect(savedProgress).toHaveBeenCalledWith(update);
  unsubscribe();
  preview.release();
  await Promise.resolve();
  expect(signal.aborted).toBe(false);
  saved.release();
  await Promise.resolve();
  expect(signal.aborted).toBe(true);
  report({ ...update, fraction: 0.9 });
  expect(savedProgress).toHaveBeenCalledTimes(1);
  expect(previewProgress).toHaveBeenCalledTimes(1);
});

it("keeps distinct Gaussian cache keys but decodes a shared acquisition locally", async () => {
  const left = createInstance();
  const right = createInstance();
  const backend = createBackend(left);
  vi.mocked(backend.createCloud)
    .mockResolvedValueOnce(left)
    .mockResolvedValueOnce(right);
  const cache = new GaussianCloudResourceCache(backend);
  const held = Promise.withResolvers<Blob>();
  const acquire = vi.fn((_url: string, signal: AbortSignal) => ({
    promise: held.promise,
    signal,
    ready: vi.fn(),
  }));
  const file = { kind: "url", url: "/opaque", format: "sog" } as const;
  const a = cache.acquire(file, {}, "left", acquire);
  const b = cache.acquire(file, {}, "right", acquire);
  expect(backend.createCloud).not.toHaveBeenCalled();
  held.resolve(new Blob(["cloud"]));
  await expect(a.promise).resolves.toBe(left);
  await expect(b.promise).resolves.toBe(right);
  const args = vi
    .mocked(backend.createCloud)
    .mock.calls.map(([source]) => source);
  expect(args).toEqual([
    expect.objectContaining({
      kind: "buffer",
      name: expect.stringMatching(/\.sog$/),
    }),
    expect.objectContaining({
      kind: "buffer",
      name: expect.stringMatching(/\.sog$/),
    }),
  ]);
  if (args[0].kind !== "buffer" || args[1].kind !== "buffer")
    throw new Error("Expected file buffers");
  expect(args[0].buffer).not.toBe(args[1].buffer);
  a.release();
  await vi.waitFor(() => expect(left.dispose).toHaveBeenCalledOnce());
  expect(right.dispose).not.toHaveBeenCalled();
  b.release();
  await vi.waitFor(() => expect(right.dispose).toHaveBeenCalledOnce());
});

it("keeps just one public reader per Gaussian resource owner and fences late decode", async () => {
  const instance = createInstance();
  const backend = createBackend(instance);
  const held = Promise.withResolvers<GaussianCloudInstance>();
  vi.mocked(backend.createCloud).mockReturnValueOnce(held.promise);
  const cache = new GaussianCloudResourceCache(backend);
  const ready = vi.fn();
  const read = vi.fn((_url: string, signal: AbortSignal) => ({
    promise: Promise.resolve(new Blob(["cloud"])),
    signal,
    ready,
  }));
  const first = cache.acquire(source, {}, "owner", read);
  const shared = cache.acquire(source, {}, "owner", read);
  expect(read).toHaveBeenCalledExactlyOnceWith(
    source.url,
    expect.any(AbortSignal),
  );
  await vi.waitFor(() => expect(backend.createCloud).toHaveBeenCalledOnce());
  first.release();
  await Promise.resolve();
  expect(read.mock.calls[0][1].aborted).toBe(false);
  shared.release();
  await Promise.resolve();
  expect(read.mock.calls[0][1].aborted).toBe(true);
  held.resolve(instance);
  await expect(first.promise).rejects.toMatchObject({ name: "AbortError" });
  expect(ready).not.toHaveBeenCalled();
  expect(instance.dispose).toHaveBeenCalledOnce();
  expect(backend.createCloud).toHaveBeenCalledOnce();
});
