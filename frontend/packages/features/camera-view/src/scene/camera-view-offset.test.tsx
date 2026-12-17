// @vitest-environment happy-dom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { PerspectiveCamera, Raycaster, Vector2, Vector3 } from "three";
import { afterEach, expect, it, vi } from "vitest";
import {
  createUserSettingsActions,
  UserSettingsActionsProvider,
} from "@camera-path/actions";
import {
  createUserSettingsStore,
  UserSettingsStoreProvider,
} from "@camera-path/store";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { Vec3 } from "@camera-path/types/project";
import { CameraViewOffset } from "./camera-view-offset";
import { DesktopCommentReframeSettings } from "../ui/desktop-comment-reframe-settings";

const state = vi.hoisted(() => ({
  current: {} as unknown,
  frame: (() => {}) as (value: unknown) => void,
  invalidate: vi.fn(),
}));

vi.mock("@react-three/fiber", () => ({
  useThree: (select: (value: unknown) => unknown) => select(state.current),
  useFrame: (frame: (value: unknown) => void) => {
    state.frame = frame;
  },
}));

const width = 1000;
const height = 800;
const inset = 160;
const canvasLeft = 30;
const canvasTop = 40;
const panelRight = 360;
const saved: Vec3 = [-2, 0, -6];
const draft: Vec3 = [1, 0.1, -6];

function FrameControls() {
  const viewport = useViewportServices();
  function open(position: Vec3, markerHalfExtent: number) {
    viewport.setDesktopCommentFrame({
      position,
      side: "left",
      left: canvasLeft + 10,
      right: canvasLeft + panelRight,
      top: canvasTop + 10,
      bottom: canvasTop + height - inset,
      markerHalfExtent,
    });
  }
  return (
    <>
      <button onClick={() => open(saved, 16)}>Saved comment</button>
      <button onClick={() => open(draft, 16)}>Draft comment</button>
      <button onClick={() => viewport.setDesktopCommentFrame(null)}>
        Close
      </button>
      <button
        onClick={() =>
          viewport.setPointFrame({
            position: draft,
            top: canvasTop,
            bottom: canvasTop + 180,
            markerHalfHeight: 16,
          })
        }
      >
        Mobile sheet
      </button>
    </>
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

it("uses the live checkbox and the same framing rule for saved and draft markers, leaving mobile and picking intact", () => {
  const camera = new PerspectiveCamera(50, width / height, 0.1, 100);
  camera.updateMatrixWorld();
  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () =>
    new DOMRect(canvasLeft, canvasTop, width, height);
  state.current = {
    camera,
    size: { width, height },
    gl: { domElement: canvas },
    invalidate: state.invalidate,
  };
  const store = createUserSettingsStore();
  const actions = createUserSettingsActions(store);
  render(
    <UserSettingsStoreProvider store={store}>
      <UserSettingsActionsProvider actions={actions}>
        <ViewportProvider>
          <DesktopCommentReframeSettings />
          <CameraViewOffset bottomInset={inset} />
          <FrameControls />
        </ViewportProvider>
      </UserSettingsActionsProvider>
    </UserSettingsStoreProvider>,
  );
  const tick = () => act(() => state.frame(state.current));
  const click = (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    tick();
  };
  const x = (position: Vec3) =>
    ((1 + new Vector3(...position).project(camera).x) * width) / 2;
  const baseline = camera.projectionMatrix.clone();
  const clearX = x(draft);
  expect(x(saved)).toBeLessThan(panelRight);
  expect(clearX).toBeGreaterThan(panelRight + 16);
  const target = (panelRight + width) / 2;
  click("Saved comment");
  expect(x(saved)).toBeCloseTo(target);
  click("Draft comment");
  expect(x(draft)).toBeCloseTo(clearX);
  const setting = screen.getByRole("checkbox", { name: /always reframe/i });
  const calls = state.invalidate.mock.calls.length;
  fireEvent.click(setting);
  expect(state.invalidate.mock.calls.length).toBeGreaterThan(calls);
  tick();
  expect(x(draft)).toBeCloseTo(target);
  click("Saved comment");
  expect(x(saved)).toBeCloseTo(target);
  click("Draft comment");
  const point = new Vector3(...draft);
  const projected = point.clone().project(camera);
  const ray = new Raycaster();
  ray.setFromCamera(new Vector2(projected.x, projected.y), camera);
  expect(ray.ray.distanceToPoint(point)).toBeCloseTo(0, 10);
  fireEvent.click(setting);
  tick();
  expect(x(draft)).toBeCloseTo(clearX);
  fireEvent.click(setting);
  tick();
  click("Close");
  expect(camera.projectionMatrix.equals(baseline)).toBe(true);
  expect(camera.view?.offsetY).toBe(inset / 2);
  click("Mobile sheet");
  expect(camera.view?.offsetX).toBe(0);
  expect(x(draft)).toBeCloseTo(clearX);
});
