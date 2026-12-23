// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import {
  Scene,
  Texture,
  TextureLoader,
  EquirectangularReflectionMapping,
} from "three";
import { afterEach, expect, it, vi } from "vitest";
import { PanoramaBackground } from "./panorama-background";

const runtime = vi.hoisted(() => ({
  scene: null as Scene | null,
  registerBackground: undefined as
    ((texture: Texture) => () => void) | undefined,
  setMessage: vi.fn(),
}));
vi.mock("@react-three/fiber", () => ({
  useThree: (select: (state: { scene: Scene | null }) => unknown) =>
    select(runtime),
}));
vi.mock("@camera-path/render-pipeline", () => ({
  useOptionalRenderPipeline: () => ({
    registerBackground: runtime.registerBackground,
  }),
}));
vi.mock("./viewport-provider", () => ({
  useViewportServices: () => runtime,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  runtime.registerBackground = undefined;
  runtime.setMessage.mockClear();
});

function mockLoads() {
  const requests: {
    success: () => void;
    fail: () => void;
    texture: Texture;
    url: string;
  }[] = [];
  vi.spyOn(TextureLoader.prototype, "load").mockImplementation(
    (url, onLoad, _progress, onError) => {
      const image = new Image();
      Object.defineProperties(image, {
        naturalWidth: { value: 32 },
        naturalHeight: { value: 16 },
      });
      const texture = new Texture(image);
      vi.spyOn(texture, "dispose");
      requests.push({
        texture,
        url,
        success: () => onLoad?.(texture),
        fail: () => onError?.(new Error("gone")),
      });
      return texture;
    },
  );
  return requests;
}

it.each(["WebGL", "WebGPU"])(
  "does not attach a stale or failed skybox in %s",
  (renderer) => {
    const scene = new Scene();
    runtime.scene = scene;
    const unregister = vi.fn();
    runtime.registerBackground =
      renderer === "WebGPU" ? vi.fn(() => unregister) : undefined;
    const requests = mockLoads();
    const view = render(<PanoramaBackground key="first" url="/first.png" />);
    const staged = {};
    const ready = vi.fn();
    view.rerender(
      <PanoramaBackground
        key="second"
        url="/second.png"
        visible={false}
        preparing={staged}
        onReady={ready}
      />,
    );
    requests[0].success();
    expect(requests[0].texture.dispose).toHaveBeenCalledOnce();
    expect(scene.background).toBeNull();
    if (renderer === "WebGPU")
      expect(runtime.registerBackground).not.toHaveBeenCalled();
    requests[1].success();
    expect(ready).toHaveBeenCalledOnce();
    expect(requests[1].texture.mapping).toBe(EquirectangularReflectionMapping);
    expect(scene.background).toBeNull();
    if (renderer === "WebGPU")
      expect(runtime.registerBackground).not.toHaveBeenCalled();
    view.rerender(
      <PanoramaBackground
        key="second"
        url="/second.png"
        presentation={staged}
        onReady={ready}
      />,
    );
    expect(requests).toHaveLength(2);
    expect(ready).toHaveBeenCalledTimes(2);
    if (renderer === "WebGL")
      expect(scene.background).toBe(requests[1].texture);
    else {
      expect(runtime.registerBackground).toHaveBeenCalledExactlyOnceWith(
        requests[1].texture,
      );
      expect(scene.background).toBeNull();
    }
    expect(scene.children).toEqual([]);
    expect(scene.environment).toBeNull();
    view.rerender(<PanoramaBackground key="replacement" url="/failed.png" />);
    expect(scene.background).toBeNull();
    expect(requests[1].texture.dispose).toHaveBeenCalledOnce();
    if (renderer === "WebGPU") expect(unregister).toHaveBeenCalledOnce();
    requests[2].fail();
    expect(runtime.setMessage).toHaveBeenLastCalledWith(
      "scene.skybox",
      expect.objectContaining({ error: true }),
    );
    view.unmount();
    expect(runtime.setMessage).toHaveBeenLastCalledWith("scene.skybox", null);
  },
);

it("retries only a failed staged panorama and ignores retired load callbacks", () => {
  const scene = new Scene();
  runtime.scene = scene;
  const requests = mockLoads();
  const preparing = {};
  const ready = vi.fn();
  const fail = vi.fn();
  const staged = (retry?: object) => (
    <PanoramaBackground
      url="/same.png"
      preparing={preparing}
      retry={retry}
      onReady={ready}
      onPreparingError={fail}
    />
  );
  const view = render(staged());
  const retryWhileLoading = {};
  view.rerender(staged(retryWhileLoading));
  expect(requests).toHaveLength(1);
  requests[0].fail();
  view.rerender(staged(retryWhileLoading));
  expect(requests).toHaveLength(1);
  expect(fail).toHaveBeenCalledOnce();

  view.rerender(staged({}));
  expect(requests).toHaveLength(2);
  expect(requests[0].texture.dispose).toHaveBeenCalledOnce();
  requests[0].success();
  requests[0].fail();
  expect(fail).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
  expect(scene.background).toBeNull();

  requests[1].success();
  expect(ready).toHaveBeenCalledOnce();
  expect(scene.background).toBe(requests[1].texture);
  view.rerender(staged({}));
  expect(requests).toHaveLength(2);
  expect(scene.background).toBe(requests[1].texture);
  expect(requests[1].texture.dispose).not.toHaveBeenCalled();

  view.unmount();
  expect(scene.background).toBeNull();
  expect(requests[0].texture.dispose).toHaveBeenCalledOnce();
  expect(requests[1].texture.dispose).toHaveBeenCalledOnce();
  ready.mockClear();
  requests[1].success();
  requests[1].fail();
  expect(ready).not.toHaveBeenCalled();
  expect(fail).toHaveBeenCalledOnce();
});

it("reports a still-missing lease once in each staged recovery generation", () => {
  runtime.scene = new Scene();
  const requests = mockLoads();
  const preparing = {};
  const onPreparingError = vi.fn();
  const view = render(<PanoramaBackground url={null} />);
  const staged = (retry?: object) => (
    <PanoramaBackground
      url={null}
      preparing={preparing}
      retry={retry}
      onPreparingError={onPreparingError}
    />
  );
  view.rerender(staged());
  expect(onPreparingError).toHaveBeenCalledOnce();
  const retry = {};
  view.rerender(staged(retry));
  view.rerender(staged(retry));
  expect(onPreparingError).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(0);
});

it.each(["WebGL", "WebGPU"])(
  "keeps an in-flight then healthy panorama and its readiness across renewed leases in %s",
  (renderer) => {
    const scene = new Scene();
    runtime.scene = scene;
    const unregister = vi.fn();
    if (renderer === "WebGPU")
      runtime.registerBackground = vi.fn(() => unregister);
    const requests = mockLoads();
    const retire = vi.fn();
    const onReady = vi.fn(() => retire);
    const view = render(
      <PanoramaBackground url="/original.png" onReady={onReady} />,
    );
    view.rerender(<PanoramaBackground url="/new.png" onReady={onReady} />);
    expect(requests.map(({ url }) => url)).toEqual(["/original.png"]);
    requests[0].success();
    view.rerender(
      <PanoramaBackground url="/newest.png" retry={{}} onReady={onReady} />,
    );
    expect(onReady).toHaveBeenCalledOnce();
    expect(retire).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0].texture.dispose).not.toHaveBeenCalled();
    if (renderer === "WebGL")
      expect(scene.background).toBe(requests[0].texture);
    else {
      expect(runtime.registerBackground).toHaveBeenCalledExactlyOnceWith(
        requests[0].texture,
      );
      expect(unregister).not.toHaveBeenCalled();
    }
    view.unmount();
    expect(retire).toHaveBeenCalledOnce();
    expect(requests[0].texture.dispose).toHaveBeenCalledOnce();
    expect(scene.background).toBeNull();
    if (renderer === "WebGPU") expect(unregister).toHaveBeenCalledOnce();
  },
);

it("uses only the latest lease after an in-flight failure and retries a renewed failed owner", () => {
  runtime.scene = new Scene();
  const requests = mockLoads();
  const onError = vi.fn();
  const renderLease = (url: string) => (
    <PanoramaBackground url={url} onError={onError} />
  );
  const view = render(renderLease("/original.png"));
  view.rerender(renderLease("/middle.png"));
  view.rerender(renderLease("/newest.png"));
  expect(requests).toHaveLength(1);
  requests[0].fail();
  requests[0].success();
  expect(requests.map(({ url }) => url)).toEqual([
    "/original.png",
    "/newest.png",
  ]);
  expect(requests[0].texture.dispose).toHaveBeenCalledOnce();
  expect(runtime.scene.background).toBeNull();
  expect(onError).not.toHaveBeenCalled();
  requests[1].fail();
  expect(onError).toHaveBeenCalledOnce();
  view.rerender(renderLease("/after-error.png"));
  expect(requests.map(({ url }) => url)).toEqual([
    "/original.png",
    "/newest.png",
    "/after-error.png",
  ]);
  expect(requests[1].texture.dispose).toHaveBeenCalledOnce();
  view.unmount();
  requests[2].fail();
  requests[2].success();
  expect(onError).toHaveBeenCalledOnce();
  expect(requests[2].texture.dispose).toHaveBeenCalledOnce();
  expect(runtime.scene.background).toBeNull();
});
