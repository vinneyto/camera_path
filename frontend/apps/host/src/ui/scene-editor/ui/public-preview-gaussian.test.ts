import { PublicPreviewFiles } from "@camera-path/actions/public-preview-files";
import { GaussianCloudResourceCache } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-resource-cache";
import type { GaussianCloudInstance } from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import { Object3D } from "three";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("feeds one scoped retry to two independent Gaussian placement cache keys", async () => {
  const owner = new AbortController();
  const files = new PublicPreviewFiles({
    projectId: "project",
    signal: owner.signal,
    isCurrent: () => !owner.signal.aborted,
  });
  const file = {
    asset_id: "asset",
    file_id: "file",
    format: "ply",
    size_bytes: 4,
    download_url:
      "/api/v1/projects/project/public-comment-scene-diffs/pin/1/files/asset/file",
  } as const;
  const held = Promise.withResolvers<Response>();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(held.promise);
  vi.stubGlobal("fetch", fetch);
  const createCloud = vi.fn(async (): Promise<GaussianCloudInstance> => ({
    bounds: null,
    getHit: vi.fn(),
    object: new Object3D(),
    setInteractionState: vi.fn(),
    dispose: vi.fn(),
  }));
  const cache = new GaussianCloudResourceCache({
    container: null,
    createCloud,
    createHighlightVolume: vi.fn(),
    dispose: vi.fn(),
    invalidate: vi.fn(),
  });
  const read = (_url: string, signal: AbortSignal) =>
    files.acquire(file, signal);
  const source = {
    kind: "url",
    url: file.download_url,
    format: "ply",
  } as const;
  files.confirm([file]);
  const failed = cache.acquire(
    source,
    {},
    "left",
    read,
    files.authorization(file),
  );
  await expect(failed.promise).rejects.toThrow("unavailable");
  failed.release();
  expect(files.blocked([file])).toEqual([file]);
  files.confirm([file]);
  const left = cache.acquire(
    source,
    {},
    "left",
    read,
    files.authorization(file),
  );
  const right = cache.acquire(
    source,
    {},
    "right",
    read,
    files.authorization(file),
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(
    file.download_url,
    expect.objectContaining({ credentials: "omit", cache: "no-store" }),
  );
  held.resolve(new Response("splat"));
  const [a, b] = await Promise.all([left.promise, right.promise]);
  expect(a.object).not.toBe(b.object);
  expect(createCloud).toHaveBeenCalledTimes(2);
  left.release();
  right.release();
  await vi.waitFor(() => {
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(b.dispose).toHaveBeenCalledOnce();
  });
  const remount = cache.acquire(
    source,
    {},
    "left",
    read,
    files.authorization(file),
  );
  expect(await remount.promise).not.toBe(a);
  expect(fetch).toHaveBeenCalledTimes(2);
  remount.release();
  owner.abort();
});
