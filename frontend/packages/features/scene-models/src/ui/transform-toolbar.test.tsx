// @vitest-environment happy-dom

import type { CameraMode, EditorTool } from "@camera-path/types/editor-state";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TransformToolbar } from "./transform-toolbar";

const state = vi.hoisted(() => ({
  canEdit: false,
  cameraMode: "orbit" as CameraMode,
  activeTool: null as EditorTool | null,
  setSceneWidget: vi.fn(),
}));

vi.mock("@camera-path/actions", () => ({ useEditorActions: () => state }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => state,
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => state,
  useEditorTool: () => state,
  useSceneInteraction: () => ({ widget: "position" }),
}));

afterEach(cleanup);

it("keeps transform order, action, active state and edit gating", () => {
  const view = render(<TransformToolbar />);
  expect(screen.queryByRole("group")).toBeNull();

  state.canEdit = true;
  view.rerender(<TransformToolbar />);
  const move = screen.getByRole<HTMLButtonElement>("button", {
    name: "Move object",
    pressed: true,
  });
  const rotate = screen.getByRole<HTMLButtonElement>("button", {
    name: "Rotate object",
    pressed: false,
  });
  expect(screen.getAllByRole("button")).toEqual([move, rotate]);
  expect(move.disabled).toBe(false);
  expect(rotate.disabled).toBe(false);
  fireEvent.click(move);
  fireEvent.click(rotate);
  expect(state.setSceneWidget.mock.calls).toEqual([["position"], ["rotation"]]);

  state.cameraMode = "trajectory";
  view.rerender(<TransformToolbar />);
  expect(move.disabled && rotate.disabled).toBe(true);

  state.cameraMode = "orbit";
  state.activeTool = "comment";
  view.rerender(<TransformToolbar />);
  expect(move.disabled && rotate.disabled).toBe(true);
});
