// @vitest-environment happy-dom

import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { MOBILE_POINT_MARKER_SIZE, ANCHOR_LABEL_BOTTOM } from "../constants";
import { MarkerGlyph } from "./marker-glyph";

it("matches the painted diameter of a fixed-size ordinary comment marker", () => {
  const { container } = render(<MarkerGlyph kind="anchor" />);
  const svg = container.querySelector("svg")!;
  const size = parseFloat(svg.style.width);
  const stroke = Number(svg.getAttribute("stroke-width"));
  expect((size * (16 + stroke)) / 24).toBeCloseTo(
    MOBILE_POINT_MARKER_SIZE.comment,
  );
  expect(svg.style.height).toBe(svg.style.width);
  expect(svg.style.bottom).toBe("0px");
  expect(svg.classList.contains("pointer-events-none")).toBe(true);
  expect(ANCHOR_LABEL_BOTTOM).toBeGreaterThanOrEqual(size);
});

it("morphs the same SVG body and aligns it to the destination marker", () => {
  const { container, rerender } = render(<MarkerGlyph kind="comment" />);
  const svg = container.querySelector("svg")!;
  const path = svg.querySelector("path")!;
  const initial = path.getAttribute("d");
  expect(parseFloat(svg.style.bottom)).toBeLessThan(0);
  rerender(<MarkerGlyph kind="anchor" />);
  expect(container.querySelector("svg")).toBe(svg);
  expect(svg.querySelector("path")).toBe(path);
  expect(path.getAttribute("d")).not.toBe(initial);
  expect(path.getAttribute("fill")).toBe("var(--app-accent)");
  expect(svg.style.bottom).toBe("0px");
  rerender(<MarkerGlyph kind="comment" />);
  expect(path.getAttribute("d")).toBe(initial);
});

it("uses the same contrasting inner circle in every anchor form", () => {
  const { container, rerender } = render(<MarkerGlyph kind="anchor" />);
  const circle = container.querySelector("circle")!;
  expect(circle.getAttribute("stroke")).toBe("var(--app-accent-contrast)");
  expect(circle.getAttribute("opacity")).toBe("1");
  rerender(<MarkerGlyph kind="anchor" highlighted />);
  expect(circle.getAttribute("stroke")).toBe("var(--app-accent-contrast)");
  rerender(<MarkerGlyph kind="comment" />);
  expect(circle.getAttribute("opacity")).toBe("0");
  rerender(<MarkerGlyph kind="anchor" />);
  expect(container.querySelector("circle")).toBe(circle);
  expect(circle.getAttribute("opacity")).toBe("1");
});
