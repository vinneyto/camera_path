// @vitest-environment happy-dom

import { SlotProvider } from "@camera-path/slots";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneViewportFrame } from "./scene-viewport-frame";

afterEach(cleanup);

it("keeps overlay controls outside the scene input surface", () => {
  const sceneTouch = vi.fn();
  const controlClick = vi.fn();
  render(
    <ThemeProvider>
      <SlotProvider
        features={[
          {
            project: {
              toolbar: [() => <button onClick={controlClick}>Action</button>],
            },
          },
        ]}
      >
        <SceneViewportFrame
          available
          renderScene={() => <canvas aria-label="Scene" />}
        />
      </SlotProvider>
    </ThemeProvider>,
  );

  const inputSurface = screen.getByLabelText("Scene").parentElement!;
  inputSurface.addEventListener("pointerdown", sceneTouch);
  const controls = screen.getByRole("group", { name: "Scene controls" });
  expect(controls.parentElement).toBe(inputSurface.parentElement);

  const action = screen.getByRole("button", { name: "Action" });
  fireEvent.pointerDown(action, { pointerType: "touch" });
  fireEvent.click(action);
  expect(controlClick).toHaveBeenCalledOnce();
  expect(sceneTouch).not.toHaveBeenCalled();
  fireEvent.pointerDown(screen.getByLabelText("Scene"), {
    pointerType: "touch",
  });
  expect(sceneTouch).toHaveBeenCalledOnce();
});
