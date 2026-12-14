// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AnchorHint } from "./hint";

const editor = vi.hoisted(() => ({ activeTool: null as string | null }));

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => false,
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => ({ cameraMode: "orbit" }),
  useEditorTool: () => editor,
}));

afterEach(() => {
  cleanup();
  editor.activeTool = null;
});

it("does not render a hint container while idle or placing a comment", () => {
  const { container, rerender } = render(<AnchorHint />);
  expect(container.childElementCount).toBe(0);
  editor.activeTool = "comment";
  rerender(<AnchorHint />);
  expect(container.childElementCount).toBe(0);
});

it("keeps feedback for active anchor placement and height adjustment", () => {
  editor.activeTool = "anchor";
  const { rerender } = render(<AnchorHint />);
  expect(screen.getByText(/anchor tool active/i)).toBeTruthy();
  editor.activeTool = "anchor-height";
  rerender(<AnchorHint />);
  expect(
    screen.getByText(/drag vertically to set anchor height/i),
  ).toBeTruthy();
});
