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

it.each(["WebGL", "WebGPU"])(
  "does not attach a stale or failed skybox in %s",
  (renderer) => {
    const scene = new Scene();
    runtime.scene = scene;
    const unregister = vi.fn();
    runtime.registerBackground =
      renderer === "WebGPU" ? vi.fn(() => unregister) : undefined;
    const requests: {
      success: () => void;
      fail: () => void;
      texture: Texture;
    }[] = [];
    vi.spyOn(TextureLoader.prototype, "load").mockImplementation(
      (_url, onLoad, _progress, onError) => {
        const image = new Image();
        Object.defineProperties(image, {
          naturalWidth: { value: 32 },
          naturalHeight: { value: 16 },
        });
        const texture = new Texture(image);
        vi.spyOn(texture, "dispose");
        requests.push({
          texture,
          success: () => onLoad?.(texture),
          fail: () => onError?.(new Error("gone")),
        });
        return texture;
      },
    );
    const view = render(<PanoramaBackground url="/first.png" />);
    view.rerender(<PanoramaBackground url="/second.png" />);
    requests[0].success();
    expect(requests[0].texture.dispose).toHaveBeenCalledOnce();
    expect(scene.background).toBeNull();
    if (renderer === "WebGPU")
      expect(runtime.registerBackground).not.toHaveBeenCalled();
    requests[1].success();
    expect(requests[1].texture.mapping).toBe(EquirectangularReflectionMapping);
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
    view.rerender(<PanoramaBackground url="/failed.png" />);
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
