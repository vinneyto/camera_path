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

it("does not render a hint container while idle or placing a model", () => {
  const { container, rerender } = render(<AnchorHint />);
  expect(container.childElementCount).toBe(0);
  editor.activeTool = "cloud";
  rerender(<AnchorHint />);
  expect(container.childElementCount).toBe(0);
});

it("gives contextual guidance for comment placement and conversion", () => {
  editor.activeTool = "comment";
  const { rerender } = render(<AnchorHint />);
  expect(screen.getByText(/click a model to place a comment/i)).toBeTruthy();
  editor.activeTool = "anchor-height";
  rerender(<AnchorHint />);
  expect(screen.getByText(/drag up to raise a comment/i)).toBeTruthy();
});
