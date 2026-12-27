// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { bindExplodedPointer } from "./bind-exploded-pointer";
import { suppressExplodedPointerTail } from "./suppress-exploded-pointer-tail";

it("disposes a terminal pointercancel fence even with no later input for that pointer", () => {
  vi.useFakeTimers();
  const registrations = vi.spyOn(window, "addEventListener");
  const handle = document.createElement("button");
  document.body.append(handle);
  const end = vi.fn();
  const pointer = (type: string, detail = 0) =>
    new PointerEvent(type, {
      pointerId: 97,
      pointerType: "pen",
      bubbles: true,
      cancelable: true,
      detail,
    });
  const cancel = bindExplodedPointer(
    handle,
    pointer("pointerdown"),
    vi.fn(),
    end,
  );
  try {
    expect(handle.dispatchEvent(pointer("pointercancel"))).toBe(false);
    expect(end).toHaveBeenCalledExactlyOnceWith(false);
    expect(handle.dispatchEvent(pointer("click"))).toBe(true);
    const signals = registrations.mock.calls.flatMap(([, , options]) =>
      typeof options === "object" && options?.signal ? [options.signal] : [],
    );
    expect(signals.length).toBeGreaterThan(0);
    vi.runAllTimers();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  } finally {
    cancel();
    handle.dispatchEvent(pointer("pointerdown"));
    handle.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("bounds the tail when a retired press receives pointercancel instead of pointerup", () => {
  vi.useFakeTimers();
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const event = (type: string, detail = 0, pointerId = 19) =>
    new PointerEvent(type, {
      pointerId,
      bubbles: true,
      cancelable: true,
      detail,
    });
  try {
    suppressExplodedPointerTail(window, 19, false);
    // An Escape, resize, or unmount can retire capture before this event.
    canvas.dispatchEvent(event("pointercancel"));
    expect(canvas.dispatchEvent(event("click", 1))).toBe(false);
    expect(canvas.dispatchEvent(event("click"))).toBe(true);
    expect(canvas.dispatchEvent(event("click", 1, 21))).toBe(true);
    vi.runAllTimers();
    expect(canvas.dispatchEvent(event("pointerup"))).toBe(true);
    canvas.dispatchEvent(event("pointerdown"));
    expect(canvas.dispatchEvent(event("click", 1))).toBe(true);
  } finally {
    canvas.dispatchEvent(event("pointerdown"));
    canvas.remove();
    vi.useRealTimers();
  }
});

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
