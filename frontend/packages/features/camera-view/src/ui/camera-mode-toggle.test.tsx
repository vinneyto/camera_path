// @vitest-environment happy-dom

import type { CameraMode } from "@camera-path/types/editor-state";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CameraModeToggle } from "./camera-mode-toggle";

const camera = vi.hoisted(() => ({
  cameraMode: "orbit" as CameraMode,
  setCameraMode: vi.fn(),
}));

vi.mock("../ports/use-camera-mode", () => ({ useCameraMode: () => camera }));

afterEach(() => {
  cleanup();
  camera.cameraMode = "orbit";
  vi.clearAllMocks();
});

it("requires a trajectory to enter camera view but always allows leaving it", () => {
  const onModeChange = vi.fn();
  const view = render(
    <CameraModeToggle
      trajectoryAvailable={false}
      onModeChange={onModeChange}
    />,
  );
  const enter = screen.getByRole<HTMLButtonElement>("button", {
    name: "View from trajectory camera",
    pressed: false,
  });
  expect(enter.disabled).toBe(true);

  view.rerender(
    <CameraModeToggle trajectoryAvailable onModeChange={onModeChange} />,
  );
  fireEvent.click(enter);
  expect(onModeChange).toHaveBeenLastCalledWith("trajectory");
  expect(camera.setCameraMode).toHaveBeenLastCalledWith("trajectory");

  camera.cameraMode = "trajectory";
  view.rerender(
    <CameraModeToggle
      trajectoryAvailable={false}
      onModeChange={onModeChange}
    />,
  );
  const leave = screen.getByRole<HTMLButtonElement>("button", {
    name: "Return to orbit camera",
    pressed: true,
  });
  expect(leave.disabled).toBe(false);
  fireEvent.click(leave);
  expect(onModeChange).toHaveBeenLastCalledWith("orbit");
  expect(camera.setCameraMode).toHaveBeenLastCalledWith("orbit");
});
