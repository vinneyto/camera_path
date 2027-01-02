// @vitest-environment happy-dom
import type { SceneTextLabel as SavedLabel } from "@camera-path/types/api";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneTextLabel } from "./scene-text-label";

vi.mock("@react-three/drei", () => ({
  Html: ({
    children,
    position,
  }: {
    children: ReactNode;
    position: number[];
  }) => <div data-world-position={position.join(",")}>{children}</div>,
}));
afterEach(cleanup);

const label: SavedLabel = {
  id: "text-label",
  project_id: "project",
  position: [1, -2, 3],
  text: "Long authored label with two lines.\nSecond line.",
  format: "plain",
  line_mode: "single-line",
  width_px: 136,
  max_height_px: null,
};

it("keeps width and world position independent from explicit line mode and source text", () => {
  const { rerender } = render(<SceneTextLabel label={label} />);
  const badge = screen.getByTestId("scene-text-label");
  expect(badge.parentElement?.dataset.worldPosition).toBe("1,-2,3");
  expect(badge.style.width).toBe("136px");
  expect(badge.textContent).toBe(
    "Long authored label with two lines. Second line.",
  );
  expect(badge.classList.contains("truncate")).toBe(true);

  rerender(<SceneTextLabel label={{ ...label, line_mode: "multiline" }} />);
  expect(badge.style.width).toBe("136px");
  expect(badge.textContent).toBe(label.text);
  expect(badge.classList.contains("whitespace-pre-wrap")).toBe(true);
  expect(badge.classList.contains("truncate")).toBe(false);

  rerender(<SceneTextLabel label={{ ...label, width_px: null }} />);
  expect(badge.style.width).toBe("max-content");
  expect(label.text).toContain("\n");
});

it("keeps Markdown inert and renders genuine block structure only for multiline", () => {
  const markdown: SavedLabel = {
    ...label,
    format: "markdown",
    line_mode: "multiline",
    text: "**Strong**\nsoft break\n\n- Item\n- *Note*\n\n[Read](javascript:alert(1)) ![X](https://example.test/x) <button>HTML</button>",
  };
  const { rerender } = render(<SceneTextLabel label={markdown} />);
  const badge = screen.getByTestId("scene-text-label");
  expect(badge.querySelector("p")?.textContent).toBe("Strong\nsoft break");
  expect(badge.querySelector("ul > li > em")?.textContent).toBe("Note");
  expect(badge.querySelector("strong")?.textContent).toBe("Strong");
  expect(badge.querySelector("a, img, button, iframe")).toBeNull();
  expect(badge.textContent).toContain("Read");

  rerender(
    <SceneTextLabel label={{ ...markdown, line_mode: "single-line" }} />,
  );
  expect(badge.querySelector("p, ul, li, br, a, img, button")).toBeNull();
  expect(badge.querySelector("strong")?.textContent).toBe("Strong");
  expect(badge.textContent?.replace(/\s+/g, " ")).toMatch(
    /Strong soft break Item Note Read/,
  );
});

it("consumes scroll-label gestures without cancelling native scrolling or sibling gestures", () => {
  const capped: SavedLabel = {
    ...label,
    line_mode: "multiline",
    format: "markdown",
    text: "**Fixture label**",
    max_height_px: 64,
  };
  const view = (value: SavedLabel, allowCameraWheel = true) => (
    <div data-desktop-camera-wheel={allowCameraWheel || undefined}>
      <SceneTextLabel label={value} />
      <canvas />
    </div>
  );
  const { container, rerender } = render(view(capped));
  const badge = screen.getByRole("group", {
    name: "Scrollable scene text label",
  });
  expect(badge.style.maxHeight).toBe("64px");
  let scrollHeight = 120;
  Object.defineProperties(badge, {
    clientHeight: { value: 64 },
    scrollHeight: { get: () => scrollHeight },
  });
  const child = badge.querySelector("strong")!;
  const received = vi.fn();
  for (const event of ["wheel", "pointerdown", "touchmove"])
    container.addEventListener(event, received);
  for (const type of ["wheel", "pointerdown", "touchmove"]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    child.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(received).not.toHaveBeenCalled();
  scrollHeight = 64;
  child.dispatchEvent(new Event("wheel", { bubbles: true }));
  child.dispatchEvent(new Event("touchmove", { bubbles: true }));
  expect(received).toHaveBeenCalledOnce();
  rerender(view(capped, false));
  child.dispatchEvent(new Event("wheel", { bubbles: true }));
  expect(received).toHaveBeenCalledOnce();
  container
    .querySelector("canvas")!
    .dispatchEvent(new Event("wheel", { bubbles: true }));
  expect(received).toHaveBeenCalledTimes(2);
  rerender(view({ ...capped, line_mode: "single-line" }));
  expect(badge.style.maxHeight).toBe("");
  expect(badge.hasAttribute("tabindex")).toBe(false);
  badge.dispatchEvent(new Event("wheel", { bubbles: true }));
  expect(received).toHaveBeenCalledTimes(3);
});
