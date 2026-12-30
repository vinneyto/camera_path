import { expect, it, vi } from "vitest";
import { paintAnnotationBrush } from "./paint-annotation-brush";

function canvas() {
  const arc = vi.fn<(x: number, y: number, r: number) => void>();
  const context = {
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    arc,
    lineTo: vi.fn(),
    fill: vi.fn(),
  };
  return { context: context as unknown as CanvasRenderingContext2D, arc };
}

it("tapers the ends of a two-point flick without thinning its interior", () => {
  const { context, arc } = canvas();
  paintAnnotationBrush(
    context,
    100,
    40,
    [
      [0.1, 0.5],
      [0.5, 0.5],
    ],
    [0.5, 1],
    4,
  );
  expect(arc.mock.calls[0].slice(0, 3)).toEqual([10, 20, 0.32]);
  expect(arc.mock.calls.at(-1)?.slice(0, 3)).toEqual([50, 20, 0.64]);
  expect(arc.mock.calls.find(([x]) => x === 22)?.[2]).toBeCloseTo(1.3);
  expect(arc.mock.calls.find(([x]) => x === 38)?.[2]).toBeCloseTo(1.7);
  expect(context.fill).toHaveBeenCalledOnce();
});

it("keeps the normal radius of a tap and a segment shorter than the brush", () => {
  const { context, arc } = canvas();
  paintAnnotationBrush(context, 100, 40, [[0.1, 0.5]], [0.5], 4);
  expect(arc.mock.calls[0].slice(0, 3)).toEqual([10, 20, 1]);
  arc.mockClear();
  paintAnnotationBrush(
    context,
    100,
    40,
    [
      [0.1, 0.5],
      [0.12, 0.5],
    ],
    [0.5, 1],
    4,
  );
  expect(arc.mock.calls.map((call) => call.slice(0, 3))).toEqual([
    [10, 20, 1],
    [12, 20, 2],
  ]);
});
