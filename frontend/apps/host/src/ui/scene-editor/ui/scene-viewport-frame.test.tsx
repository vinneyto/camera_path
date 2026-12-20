// @vitest-environment happy-dom

import { SlotProvider } from "@camera-path/slots";
import {
  useDesktopMarkerLayer,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SceneViewportFrame } from "./scene-viewport-frame";

afterEach(cleanup);

it("closes a body-portaled scene menu when a keyboard preview opens", () => {
  const select = vi.fn();
  function Scene() {
    const { openMenu } = useViewportServices();
    return (
      <button
        onContextMenu={() =>
          openMenu([{ label: "Delete anchor", onSelect: select }], {
            x: 10,
            y: 10,
          })
        }
      >
        Anchor
      </button>
    );
  }
  function frame(previewing: boolean) {
    return (
      <ThemeProvider>
        <SlotProvider features={[]}>
          <SceneViewportFrame
            available
            previewing={previewing}
            renderScene={() => <Scene />}
          />
        </SlotProvider>
      </ThemeProvider>
    );
  }
  const subject = render(frame(false));
  fireEvent.contextMenu(screen.getByRole("button", { name: "Anchor" }));
  expect(screen.getByRole("menu").parentElement).toBe(document.body);
  subject.rerender(frame(true));
  expect(screen.queryByRole("menu")).toBeNull();
  subject.rerender(frame(false));
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.contextMenu(screen.getByRole("button", { name: "Anchor" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete anchor" }));
  expect(select).toHaveBeenCalledOnce();
});

it("keeps projected desktop pin targets outside the inert renderer in preview", () => {
  const select = vi.fn();
  function ProjectedPin() {
    const desktopMarkerLayer = useDesktopMarkerLayer();
    const [target, setTarget] = useState<HTMLDivElement | null>(null);
    useLayoutEffect(
      () => setTarget(desktopMarkerLayer?.current ?? null),
      [desktopMarkerLayer],
    );
    const button = <button onClick={select}>Open comment: Second pin</button>;
    return target ? createPortal(button, target) : button;
  }
  const { container } = render(
    <ThemeProvider>
      <SlotProvider features={[]}>
        <SceneViewportFrame
          available
          previewing
          renderScene={() => (
            <>
              <canvas />
              <ProjectedPin />
            </>
          )}
        />
      </SlotProvider>
    </ThemeProvider>,
  );
  expect(container.querySelector("canvas")?.closest("[inert]")).toBeTruthy();
  const pin = screen.getByRole("button", { name: "Open comment: Second pin" });
  expect(pin.closest("[inert]")).toBeNull();
  fireEvent.click(pin);
  expect(select).toHaveBeenCalledOnce();
});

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
