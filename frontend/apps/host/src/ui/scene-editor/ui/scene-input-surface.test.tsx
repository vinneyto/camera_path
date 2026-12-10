// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneInputSurface } from "./scene-input-surface";

vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => true,
}));

afterEach(cleanup);

it("suppresses the native menu on touch-origin canvas gestures only", () => {
  render(
    <>
      <SceneInputSurface>
        <canvas aria-label="Scene" />
      </SceneInputSurface>
      <textarea aria-label="Comment" />
      <button>Toolbar action</button>
    </>,
  );
  const canvas = screen.getByLabelText("Scene");
  expect(canvas.parentElement?.classList.contains("touch-scene-surface")).toBe(
    true,
  );

  fireEvent.pointerDown(canvas, { pointerType: "touch" });
  expect(fireEvent.contextMenu(canvas)).toBe(false);
  expect(fireEvent.contextMenu(screen.getByRole("textbox"))).toBe(true);
  expect(fireEvent.contextMenu(screen.getByRole("button"))).toBe(true);

  fireEvent.pointerDown(canvas, { pointerType: "mouse" });
  expect(fireEvent.contextMenu(canvas)).toBe(true);
});
