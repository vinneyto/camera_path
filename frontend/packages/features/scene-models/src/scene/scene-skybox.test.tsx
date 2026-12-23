// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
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
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  runtime.setMessage.mockClear();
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
  const object = {
    id: "skybox",
    library_asset_file_id: "file",
    download_url: "/same.png",
  };
  const panorama = { owner: "exact-saved-panorama", object };
  const held = { objects: [object] };
  const successor = { objects: [{ ...object }] };
  const nextSuccessor = { objects: [{ ...object }] };
  const failReview = vi.fn();
  const shown = { panorama, reviewAfter: held, failReview };
  const stage = (stamp: typeof successor, assetRetry?: object) => ({
    ...shown,
    applyHandoff: {
      successor: stamp,
      successorPanorama: { ...panorama, object: stamp.objects[0] },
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
  expect(failReview).toHaveBeenCalledExactlyOnceWith(
    held,
    expect.any(Error),
    object,
  );
  rerender(stage(successor));
  expect(failures).toHaveLength(1);
  expect(failReview).toHaveBeenCalledTimes(2);
  expect(failReview).toHaveBeenLastCalledWith(
    successor,
    expect.any(Error),
    successor.objects[0],
  );
  rerender(stage(successor));
  act(() => failures[0]());
  expect(failReview).toHaveBeenCalledTimes(2);

  const assetRetry = {};
  rerender(stage(successor, assetRetry));
  expect(load.mock.calls.map(([url]) => url)).toEqual([
    "/same.png",
    "/same.png",
  ]);
  act(() => failures[0]());
  expect(failReview).toHaveBeenCalledTimes(2);
  act(() => failures[1]());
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
