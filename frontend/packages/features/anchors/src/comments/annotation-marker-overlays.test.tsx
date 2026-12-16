// @vitest-environment happy-dom
import { render, cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { AnnotationMarkerOverlays } from "./annotation-marker-overlays";

afterEach(cleanup);

it("uses the frozen normalized marker locations in a passive, semi-transparent layer and removes them on unmount", () => {
  const a = document.createElement("div");
  const b = document.createElement("div");
  a.textContent = "Comment";
  b.textContent = "Anchor";
  const { container, unmount } = render(
    <AnnotationMarkerOverlays
      overlays={[
        { x: 0.25, y: 0.25, element: a },
        { x: 0.75, y: 0.5, element: b },
      ]}
    />,
  );
  const layer = container.querySelector<HTMLElement>(
    "[data-annotation-markers]",
  )!;
  expect(layer.classList).toContain("opacity-50");
  expect(layer.classList).toContain("pointer-events-none");
  expect(layer.hasAttribute("inert")).toBe(true);
  expect(layer.getAttribute("aria-hidden")).toBe("true");
  expect((layer.children[0] as HTMLElement).style.left).toBe("25%");
  expect((layer.children[1] as HTMLElement).style.left).toBe("75%");
  expect(layer.textContent).toBe("CommentAnchor");
  unmount();
  expect(container.children).toHaveLength(0);
});
