// @vitest-environment happy-dom
import type { SceneSurfaceReady } from "@camera-path/scene-runtime/surface";
import type { SceneObject } from "@camera-path/types/api";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { SceneClouds } from "./scene-clouds";
import { SceneModels } from "./scene";

const h = vi.hoisted(() => ({
  displayed: {
    scene: { isSuccess: true },
    objects: [] as SceneObject[],
    previewing: false,
  },
  clouds: null as ComponentProps<typeof SceneClouds> | null,
  services: { frame: vi.fn(), reportBounds: vi.fn() },
  viewport: { setMessage: vi.fn() },
}));
vi.mock("@camera-path/api/resources/use-displayed-scene-models", () => ({
  useDisplayedSceneModels: () => h.displayed,
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => ({ cameraMode: "orbit" }),
  useEditorTool: () => ({ activeTool: null, pendingCloud: null }),
  usePlaybackState: () => ({ playing: false }),
}));
vi.mock("@camera-path/actions", () => ({
  useSceneObjectActionMutation: () => ({}),
  useSceneObjectTransform: () => ({}),
}));
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => ({
  useSceneServices: () => h.services,
}));
vi.mock("@camera-path/scene-runtime/viewport/viewport-provider", () => ({
  useViewportServices: () => h.viewport,
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => false,
}));
vi.mock("@camera-path/scene-runtime/viewport/use-surface-events", () => ({
  useSurfaceEvents: () => ({}),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-scene-event", () => ({
  useSceneEvent: () => undefined,
}));
vi.mock("./use-cloud-placement-raycast", () => ({
  useCloudPlacementRaycast: () => undefined,
}));
// Scene edit ownership is exercised by the browser fixture; this fixture
// isolates canonical versus historical renderer callbacks.
vi.mock("./use-scene-edits", () => ({ useSceneEdits: () => undefined }));
vi.mock("./use-cloud-placement-interaction", () => ({
  useCloudPlacementInteraction: () => ({
    preview: null,
    placed: null,
    resourceKeyForCloud: () => undefined,
    finishPlacement: () => undefined,
  }),
}));
vi.mock("./scene-clouds", () => ({
  SceneClouds: (props: ComponentProps<typeof SceneClouds>) => {
    h.clouds = props;
    return <output>{props.clouds[0].position[0]}</output>;
  },
}));

const live = [
  {
    id: "model",
    name: "Delayed model",
    parent_id: null,
    position: [100, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    visible: true,
  },
] as SceneObject[];
const historical: SceneObject[] = [{ ...live[0], position: [-100, 0, 0] }];
const bounds = (x: number): SceneSurfaceReady => ({
  bounds: {
    center: [x, 0, 0],
    radius: 2,
    min: [x - 2, -2, -2],
    max: [x + 2, 2, 2],
  },
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each(["during preview", "after exit"])(
  "isolates delayed historical bounds reported %s",
  (when) => {
    h.displayed = { ...h.displayed, objects: live, previewing: false };
    const view = render(<SceneModels />);
    expect(h.services.frame).toHaveBeenLastCalledWith(
      expect.objectContaining({ center: [100, 0, 0] }),
    );
    h.services.frame.mockClear();
    h.services.reportBounds.mockClear();

    h.displayed = { ...h.displayed, objects: historical, previewing: true };
    view.rerender(<SceneModels />);
    expect(screen.getByText("-100")).toBeTruthy();
    const reportHistorical = h.clouds!.onReady;
    if (when === "during preview")
      act(() => reportHistorical("model", bounds(-100)));
    expect(h.services.frame).not.toHaveBeenCalled();

    h.displayed = { ...h.displayed, objects: live, previewing: false };
    view.rerender(<SceneModels />);
    expect(screen.getByText("100")).toBeTruthy();
    if (when === "after exit")
      act(() => reportHistorical("model", bounds(-100)));
    act(() => h.clouds!.onReady("model", bounds(120)));
    expect(
      h.services.frame.mock.calls.map(([value]) => value.center[0]),
    ).toEqual([100, 120]);
    expect(
      h.services.reportBounds.mock.calls
        .filter(([, value]) => value)
        .map(([, value]) => value.center[0]),
    ).toEqual([120]);
  },
);

it("normally frames the pending position, then canonical bounds once loaded", () => {
  h.displayed = { ...h.displayed, objects: live, previewing: false };
  render(<SceneModels />);
  act(() => h.clouds!.onReady("model", bounds(120)));
  act(() => h.clouds!.onReady("model", bounds(150)));
  expect(h.services.frame.mock.calls.map(([value]) => value.center[0])).toEqual(
    [100, 120],
  );
});
