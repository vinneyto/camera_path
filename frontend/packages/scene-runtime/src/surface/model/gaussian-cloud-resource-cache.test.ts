import { Object3D } from "three";
import { describe, expect, it, vi } from "vitest";

import { GaussianCloudResourceCache } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-resource-cache";
import type {
  GaussianCloudInstance,
  GaussianRenderingBackend,
} from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";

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

it("claims only a new cloud owner and blocks a denied load before the backend", async () => {
  const instance = createInstance();
  const backend = createBackend(instance);
  const held = Promise.withResolvers<GaussianCloudInstance>();
  vi.mocked(backend.createCloud).mockReturnValueOnce(held.promise);
  const cache = new GaussianCloudResourceCache(backend);
  const settle = vi.fn();
  const claim = vi.fn().mockReturnValueOnce(settle).mockReturnValue(false);
  const first = cache.acquire(source, {}, "owner", claim);
  const shared = cache.acquire(source, {}, "owner", claim);
  expect(claim).toHaveBeenCalledExactlyOnceWith(source.url);
  first.release();
  await Promise.resolve();
  expect(settle).not.toHaveBeenCalled();
  shared.release();
  await Promise.resolve();
  expect(settle).toHaveBeenCalledExactlyOnceWith(false);
  const denied = cache.acquire(source, {}, "owner", claim);
  await expect(denied.promise).rejects.toThrow("retry is no longer available");
  held.resolve(instance);
  await first.promise;
  expect(settle).not.toHaveBeenCalledWith(true);
  expect(backend.createCloud).toHaveBeenCalledOnce();
});
