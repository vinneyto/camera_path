// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { suppressExplodedPointerTail } from "./suppress-exploded-pointer-tail";

it("contains a canceled press through its trailing release and scene click, but not the next press", () => {
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const release = vi.fn();
  const click = vi.fn();
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("click", click);
  const event = (type: string, detail = 0) =>
    new PointerEvent(type, {
      pointerId: 7,
      pointerType: "mouse",
      bubbles: true,
      cancelable: true,
      detail,
    });
  try {
    suppressExplodedPointerTail(window, 7, false);
    expect(canvas.dispatchEvent(event("pointerup"))).toBe(false);
    expect(canvas.dispatchEvent(event("click", 1))).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(canvas.dispatchEvent(event("click"))).toBe(true); // Keyboard activation.
    canvas.dispatchEvent(event("pointerdown"));
    expect(canvas.dispatchEvent(event("pointerup"))).toBe(true);
    expect(canvas.dispatchEvent(event("click", 1))).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(2);
  } finally {
    canvas.dispatchEvent(event("pointerdown"));
    canvas.remove();
  }
});
