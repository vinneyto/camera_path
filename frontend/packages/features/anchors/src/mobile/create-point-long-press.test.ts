import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPointLongPress } from "./create-point-long-press";

const touch = {
  pointerId: 1,
  pointerType: "touch",
  isPrimary: true,
  clientX: 40,
  clientY: 60,
};
const point = {
  kind: "surface",
  modelId: "model",
  hit: { position: [1, 2, 3], normal: [0, 1, 0] },
} as const;
const surface = {
  ...point,
  hit: { position: [...point.hit.position], normal: [...point.hit.normal] },
} satisfies Parameters<ReturnType<typeof createPointLongPress>["hit"]>[1];
const second = { ...touch, pointerId: 2, isPrimary: false };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("opens after the hold threshold while the finger is still down", () => {
  const open = vi.fn();
  const stopInertia = vi.fn(() => {
    press.cancel(); // The flush can synchronously emit controlsChange.
  });
  const press = createPointLongPress(open, stopInertia);
  press.down(touch, true);
  expect(stopInertia).toHaveBeenCalledOnce();
  press.hit(touch, surface);
  vi.advanceTimersByTime(499);
  expect(open).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(open).toHaveBeenCalledExactlyOnceWith(surface);
  expect(press.release(touch)).toBe(surface);
  expect(press.release(touch)).toBeNull();
  expect(open).toHaveBeenCalledOnce();
});

it("ignores short taps, misses, and presses on an overlay", () => {
  const open = vi.fn();
  const press = createPointLongPress(open);
  press.down(touch, true);
  press.hit(touch, surface);
  vi.advanceTimersByTime(499);
  expect(press.release(touch)).toBeNull();
  press.down(touch, true);
  vi.advanceTimersByTime(500);
  press.release(touch);
  press.down(touch, false);
  press.hit(touch, surface);
  vi.advanceTimersByTime(500);
  press.release(touch);
  expect(open).not.toHaveBeenCalled();
});

it.each([
  ["drag", (press) => press.move({ ...touch, clientX: 51 })],
  ["pinch", (press) => press.down(second, true)],
  ["finger outside the scene", (press) => press.down(second, false)],
  ["canceled touch", (press) => press.end(touch)],
  ["orbit controls", (press) => press.cancel()],
  ["blur", (press) => press.reset()],
] satisfies [
  string,
  (press: ReturnType<typeof createPointLongPress>) => void,
][])("cancels for %s and accepts a fresh long press", (_, interrupt) => {
  const open = vi.fn();
  const press = createPointLongPress(open);
  press.down(touch, true);
  press.hit(touch, surface);
  interrupt(press);
  vi.advanceTimersByTime(500);
  press.release(touch);
  expect(open).not.toHaveBeenCalled();

  press.end(second);
  press.end(touch);
  press.down(touch, true);
  press.hit(touch, surface);
  vi.advanceTimersByTime(500);
  press.release(touch);
  expect(open).toHaveBeenCalledExactlyOnceWith(surface);
});
