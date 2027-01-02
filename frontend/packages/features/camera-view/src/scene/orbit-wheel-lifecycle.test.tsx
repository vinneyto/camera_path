// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { createRoot } from "@react-three/fiber";
import { act, StrictMode } from "react";
import type { WebGLRenderer } from "three";
import type { OrbitControls } from "three-stdlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CameraViewScene } from "./scene";

vi.mock("@camera-path/api/resources", () => ({
  useDisplayedTrajectory: () => ({}),
}));
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => {
  const services = { orbitTarget: [0, 0, 0], setOrbitTarget: () => {} };
  return { useSceneServices: () => services };
});
vi.mock("@camera-path/scene-runtime/viewport/viewport-provider", async () => {
  const { SceneEvents } =
    await import("@camera-path/scene-runtime/viewport/scene-events");
  const services = {
    events: new SceneEvents(),
    orbitCamera: { connect: () => () => {} },
    closeMenu: () => {},
  };
  return { useViewportServices: () => services };
});
vi.mock("./camera-view-offset", () => ({ CameraViewOffset: () => null }));
vi.mock("./use-desktop-camera-look", () => ({
  useDesktopCameraLook: () => undefined,
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function trackCameraMode() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const observeCameraMode = actions.observeCameraMode;
  const active = new Set<() => void>();
  actions.observeCameraMode = (listener) => {
    const unsubscribe = observeCameraMode(listener);
    active.add(unsubscribe);
    return () => {
      active.delete(unsubscribe);
      unsubscribe();
    };
  };
  return { store, actions, active };
}

async function mountOrbit(
  { store, actions }: ReturnType<typeof trackCameraMode>,
  strict: boolean,
) {
  const host = document.createElement("div");
  const canvas = document.createElement("canvas");
  const marker = document.createElement("button");
  host.append(canvas, marker);
  const root = createRoot(canvas);
  // Use real Fiber, Drei and three-stdlib without a GPU renderer.
  await root.configure({
    camera: { position: [0, 0, 6] },
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
    events: () => ({ enabled: true, priority: 1, connected: host }),
    gl: {
      render: vi.fn(),
      setSize: vi.fn(),
      setPixelRatio: vi.fn(),
      domElement: canvas,
    } as unknown as WebGLRenderer,
  });
  const scene = (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <CameraViewScene />
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  let fiber!: ReturnType<typeof root.render>;
  await act(async () => {
    fiber = root.render(strict ? <StrictMode>{scene}</StrictMode> : scene);
  });
  return {
    getControls: () => fiber.getState().controls as OrbitControls | null,
    replaceCamera: async () => {
      const replacement = fiber.getState().camera.clone();
      replacement.position.z = 8;
      await act(async () => fiber.setState({ camera: replacement }));
      return replacement;
    },
    wheel: () =>
      marker.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 72,
          bubbles: true,
          cancelable: true,
        }),
      ),
    host,
    unmount: async () => act(async () => root.unmount()),
  };
}

it.each([false, true])(
  "keeps one live Orbit wheel observer through camera replacement (StrictMode=%s)",
  async (strict) => {
    const mode = trackCameraMode();
    const mounted = await mountOrbit(mode, strict);
    const first = mounted.getControls()!;
    let next: OrbitControls | null = null;
    try {
      expect(mode.active.size).toBe(1);
      expect(first.enableZoom).toBe(true);
      const camera = await mounted.replaceCamera();
      next = mounted.getControls()!;
      expect(next).not.toBe(first);
      expect(next.object).toBe(camera);
      expect.soft(mode.active.size).toBe(1);
      expect.soft(first.enableZoom).toBe(false);
      expect(next.enableZoom).toBe(true);
      const distance = next.getDistance();
      expect(mounted.wheel()).toBe(false); // Native Orbit wheel owns the event.
      expect(next.getDistance()).not.toBe(distance);

      const orbitDistance = next.getDistance();
      await act(async () => {
        mode.actions.setCameraMode("trajectory");
        expect(next!.domElement).toBe(mounted.host); // Still mounted in this turn.
        expect(next!.enableZoom).toBe(false);
        expect(mounted.wheel()).toBe(true); // The marker wheel can bubble uncancelled.
        expect(next!.getDistance()).toBe(orbitDistance);
        mode.actions.setCameraMode("orbit");
        expect(next!.enableZoom).toBe(true);
        expect.soft(first.enableZoom).toBe(false);
      });
    } finally {
      await mounted.unmount();
    }
    expect.soft(mode.active.size).toBe(0);
    expect(next!.enableZoom).toBe(false);
    mode.actions.setCameraMode("trajectory");
    mode.actions.setCameraMode("orbit");
    expect.soft(first.enableZoom).toBe(false);
    expect.soft(next!.enableZoom).toBe(false);
  },
);

it("retiring one Fiber viewport leaves the other Orbit observer live", async () => {
  const mode = trackCameraMode();
  const first = await mountOrbit(mode, false);
  const second = await mountOrbit(mode, true);
  const retired = first.getControls()!;
  const live = second.getControls()!;
  try {
    expect(mode.active.size).toBe(2);
    await first.unmount();
    expect(mode.active.size).toBe(1);
    await act(async () => {
      mode.actions.setCameraMode("trajectory");
      expect(live.enableZoom).toBe(false);
      mode.actions.setCameraMode("orbit");
      expect(live.enableZoom).toBe(true);
      expect(retired.enableZoom).toBe(false);
    });
  } finally {
    await first.unmount();
    await second.unmount();
  }
  expect(mode.active.size).toBe(0);
});
