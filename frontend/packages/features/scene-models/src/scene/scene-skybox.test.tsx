// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { readScenePanorama } from "@camera-path/scene-runtime/viewport/read-scene-panorama";
import type { SceneObject } from "@camera-path/types/api";
import { Scene, Texture, TextureLoader } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { SceneSkybox } from "./scene-skybox";

const runtime = vi.hoisted(() => ({
  services: {} as Record<string, unknown>,
  scene: null as Scene | null,
  setMessage: vi.fn(),
}));
vi.mock("@react-three/fiber", () => ({
  useThree: (select: (state: { scene: Scene | null }) => unknown) =>
    select(runtime),
}));
vi.mock("@camera-path/render-pipeline", () => ({
  useOptionalRenderPipeline: () => undefined,
}));
vi.mock("@camera-path/scene-runtime/viewport/viewport-provider", () => ({
  useViewportServices: () => runtime,
}));
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => ({
  useSceneServices: () => runtime.services,
  useOptionalSceneServices: () => runtime.services,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  runtime.setMessage.mockClear();
});

const savedSkybox: SceneObject = {
  id: "skybox",
  project_id: "project",
  name: "Skybox",
  skybox: true,
  visible: true,
  parent_id: null,
  sort_order: 0,
  format: "png",
  library_asset_id: "panorama",
  library_asset_file_id: "saved-file",
  download_url: "/saved.png",
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
};

it.each(["empty", "with an independent model"])(
  "keeps an unchanged saved skybox failure on the ordinary path in Before (%s)",
  (side) => {
    runtime.scene = new Scene();
    const load = vi
      .spyOn(TextureLoader.prototype, "load")
      .mockReturnValue(new Texture());
    const canonical = [savedSkybox];
    const independent: SceneObject = {
      ...savedSkybox,
      id: "independent",
      skybox: false,
      library_asset_id: null,
      library_asset_file_id: null,
      format: null,
      download_url: null,
    };
    const objects = side === "empty" ? canonical : [...canonical, independent];
    const before = { objects };
    const failReview = vi.fn();
    runtime.services = {
      panorama: readScenePanorama(objects, before, canonical),
      reviewAfter: before, // The host still needs the Before frame receipt.
      failReview,
    };
    render(<SceneSkybox />);

    expect(load).toHaveBeenCalledOnce();
    act(() => load.mock.calls[0][3]?.(new Error("503")));
    expect(runtime.setMessage).toHaveBeenCalledExactlyOnceWith(
      "scene.skybox",
      expect.objectContaining({ error: true }),
    );
    expect(failReview).not.toHaveBeenCalled();
  },
);

it("keeps a proposal panorama failure on the preview path", () => {
  runtime.scene = new Scene();
  const load = vi
    .spyOn(TextureLoader.prototype, "load")
    .mockReturnValue(new Texture());
  const object = {
    ...savedSkybox,
    library_asset_file_id: "new-file",
    download_url: "/new.png",
  };
  const after = { objects: [object] };
  const failReview = vi.fn();
  runtime.services = {
    panorama: readScenePanorama(after.objects, after, [savedSkybox]),
    reviewAfter: after,
    failReview,
  };
  render(<SceneSkybox />);

  expect(load).toHaveBeenCalledOnce();
  act(() => load.mock.calls[0][3]?.(new Error("503")));
  expect(failReview).toHaveBeenCalledExactlyOnceWith(
    after,
    expect.any(Error),
    object,
  );
  expect(runtime.setMessage).not.toHaveBeenCalled();
});

it("reports a failed unchanged saved skybox once to each staged successor and retry", () => {
  runtime.scene = new Scene();
  const failures: (() => void)[] = [];
  const load = vi
    .spyOn(TextureLoader.prototype, "load")
    .mockImplementation((_url, _ready, _progress, onError) => {
      failures.push(() => onError?.(new Error("503")));
      return new Texture();
    });
  const object = { ...savedSkybox, download_url: "/same.png" };
  const held = { objects: [object] };
  const successor = { objects: [{ ...object }] };
  const nextSuccessor = { objects: [{ ...object }] };
  const failReview = vi.fn();
  const shown = {
    panorama: readScenePanorama(held.objects, held, held.objects),
    reviewAfter: held,
    failReview,
  };
  const stage = (stamp: typeof successor, assetRetry?: object) => ({
    ...shown,
    applyHandoff: {
      successor: stamp,
      successorPanorama: readScenePanorama(stamp.objects, stamp, held.objects),
      assetRetry,
    },
  });
  runtime.services = shown;
  const view = render(<SceneSkybox />);
  const rerender = (services: Record<string, unknown>) => {
    runtime.services = services;
    view.rerender(<SceneSkybox />);
  };
  expect(failures).toHaveLength(1);
  act(() => failures[0]());
  expect(failReview).not.toHaveBeenCalled();
  expect(runtime.setMessage).toHaveBeenCalledExactlyOnceWith(
    "scene.skybox",
    expect.objectContaining({ error: true }),
  );
  rerender(stage(successor));
  expect(failures).toHaveLength(1);
  expect(failReview).toHaveBeenCalledExactlyOnceWith(
    successor,
    expect.any(Error),
    successor.objects[0],
  );
  rerender(stage(successor));
  act(() => failures[0]());
  expect(failReview).toHaveBeenCalledOnce();

  const assetRetry = {};
  rerender(stage(successor, assetRetry));
  expect(load.mock.calls.map(([url]) => url)).toEqual([
    "/same.png",
    "/same.png",
  ]);
  act(() => failures[0]());
  expect(failReview).toHaveBeenCalledOnce();
  act(() => failures[1]());
  expect(runtime.setMessage).toHaveBeenLastCalledWith(
    "scene.skybox",
    expect.objectContaining({ error: true }),
  );
  expect(
    failReview.mock.calls.filter(([stamp]) => stamp === successor),
  ).toHaveLength(2);
  const failureCount = failReview.mock.calls.length;
  rerender(stage(successor, assetRetry));
  expect(failReview).toHaveBeenCalledTimes(failureCount);

  rerender(shown);
  rerender(stage(nextSuccessor));
  expect(failures).toHaveLength(2);
  expect(failReview).toHaveBeenCalledTimes(failureCount + 1);
  expect(failReview).toHaveBeenLastCalledWith(
    nextSuccessor,
    expect.any(Error),
    nextSuccessor.objects[0],
  );
  rerender(stage(successor, assetRetry));
  expect(failReview).toHaveBeenCalledTimes(failureCount + 1);
  view.unmount();
  act(() => failures[1]());
  expect(failReview).toHaveBeenCalledTimes(failureCount + 1);
});

it("only feeds the acquired blob URL to the texture loader and ignores a retired load", async () => {
  runtime.scene = new Scene();
  const first = Promise.withResolvers<Blob>();
  const png = new Blob(["validated"], { type: "image/png" });
  const readPublicAsset = vi
    .fn((_url: string, signal: AbortSignal) => ({
      signal,
      promise: Promise.resolve(png),
      ready() {},
    }))
    .mockImplementationOnce((_url, signal) => ({
      signal,
      promise: first.promise,
      ready() {},
    }));
  const blobUrl = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:validated");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const image = new Image();
  Object.defineProperties(image, {
    naturalWidth: { value: 1024 },
    naturalHeight: { value: 512 },
  });
  const texture = new Texture(image);
  const load = vi
    .spyOn(TextureLoader.prototype, "load")
    .mockReturnValue(texture);
  const object = {
    ...savedSkybox,
    library_asset_file_id: "preview-file",
    download_url: "/scoped.png",
  };
  const presentation = { objects: [object] };
  const failReview = vi.fn();
  runtime.services = {
    panorama: readScenePanorama(presentation.objects, presentation, [
      savedSkybox,
    ]),
    reviewAfter: presentation,
    readPublicAsset,
    failReview,
  };
  render(<SceneSkybox />).unmount();
  expect(readPublicAsset.mock.calls[0][1].aborted).toBe(true);
  await act(async () => first.resolve(png));
  expect(load).not.toHaveBeenCalled();
  const view = render(<SceneSkybox />);
  await act(async () => {});
  expect(blobUrl).toHaveBeenCalledExactlyOnceWith(png);
  expect(load).toHaveBeenCalledExactlyOnceWith(
    "blob:validated",
    expect.any(Function),
    undefined,
    expect.any(Function),
  );
  act(() => load.mock.calls[0][1]?.(texture));
  expect(runtime.scene.background).toBe(texture);
  expect(failReview).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:validated");
  view.unmount();
  expect(runtime.scene.background).toBeNull();
});
