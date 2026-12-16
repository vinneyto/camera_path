import { expect, it } from "vitest";
import { selectAnchorMarkerAppearance } from "./select-anchor-marker-appearance";

it.each([
  [false, false, false, 40],
  [true, false, false, 70],
  [false, true, false, 70],
  [false, false, true, 70],
] as const)(
  "uses the live accent for the label in all interaction states",
  (hovered, selected, dragging, opacity) => {
    const appearance = selectAnchorMarkerAppearance({
      hovered,
      selected,
      dragging,
    });
    expect(appearance.labelBorderClass).toBe(
      `border-[color:var(--app-accent)]/${opacity}`,
    );
  },
);
