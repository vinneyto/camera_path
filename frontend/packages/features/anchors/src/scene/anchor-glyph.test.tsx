// @vitest-environment happy-dom

import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { MOBILE_POINT_MARKER_SIZE, ANCHOR_LABEL_BOTTOM } from "../constants";
import { AnchorGlyph } from "./anchor-glyph";

it("matches the painted diameter of a fixed-size ordinary comment marker", () => {
  const { container } = render(<AnchorGlyph colorClass="text-red-500" />);
  const svg = container.querySelector("svg")!;
  const size = parseFloat(svg.style.width);
  const stroke = Number(svg.getAttribute("stroke-width"));
  expect((size * (16 + stroke)) / 24).toBeCloseTo(
    MOBILE_POINT_MARKER_SIZE.comment,
  );
  expect(svg.style.height).toBe(svg.style.width);
  expect(svg.classList.contains("bottom-0")).toBe(true);
  expect(svg.classList.contains("pointer-events-none")).toBe(true);
  expect(ANCHOR_LABEL_BOTTOM).toBeGreaterThanOrEqual(size);
});
