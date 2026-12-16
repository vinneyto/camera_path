// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { bindMarkerPointer } from "./bind-marker-pointer";

function setup(pointerType = "mouse") {
  const button = document.body.appendChild(document.createElement("button"));
  button.setPointerCapture = vi.fn();
  button.releasePointerCapture = vi.fn();
  button.hasPointerCapture = vi.fn(() => true);
  const preview = vi.fn();
  const end = vi.fn();
  const sample = vi.fn(({ y }: { y: number }) =>
    y < 100
      ? {
          icon: "anchor" as const,
          lift: 1,
          position: [1, 3, 5] as [number, number, number],
          commit: y <= 80,
        }
      : null,
  );
  const drag = {
    sample,
    get moved() {
      return sample.mock.calls.some(([{ y }]) => y < 100);
    },
  };
  const cancel = bindMarkerPointer(button, 1, drag, preview, end);
  const send = (type: string, y: number, pointerId = 1) =>
    button.dispatchEvent(
      new PointerEvent(type, {
        pointerId,
        clientY: y,
        pointerType,
        isPrimary: pointerId === 1,
        bubbles: true,
      }),
    );
  return { button, preview, end, sample, cancel, send };
}
afterEach(() => document.body.replaceChildren());

it.each(["mouse", "touch"])(
  "previews a %s drag locally and commits once at release",
  (pointerType) => {
    const test = setup(pointerType);
    test.send("pointermove", 60);
    expect(test.preview).toHaveBeenLastCalledWith({
      icon: "anchor",
      lift: 1,
      position: [1, 3, 5],
      commit: true,
    });
    expect(test.end).not.toHaveBeenCalled();
    test.send("pointerup", 60);
    test.send("pointerup", 60);
    expect(test.end).toHaveBeenCalledExactlyOnceWith(
      true,
      expect.objectContaining({ commit: true }),
    );
    expect(test.button.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(
      1,
    );
  },
);

it("uses the release coordinates if the last delivered move was below threshold", () => {
  const test = setup();
  test.send("pointermove", 102);
  test.send("pointerup", 60);
  expect(test.end).toHaveBeenCalledExactlyOnceWith(
    true,
    expect.objectContaining({ commit: true }),
  );
});

it("owns Escape during a drag without dismissing the open composer", () => {
  const test = setup();
  const dismiss = vi.fn();
  window.addEventListener("keydown", dismiss, { once: true });
  test.send("pointermove", 60);
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  test.button.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(dismiss).not.toHaveBeenCalled();
  window.removeEventListener("keydown", dismiss);
});

it.each([
  "escape",
  "pointercancel",
  "lostpointercapture",
  "second pointer",
  "below threshold",
  "tap",
])("does not convert on %s", (ending) => {
  const test = setup("touch");
  if (ending !== "tap") test.send("pointermove", 60);
  if (ending === "escape")
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  else if (ending === "second pointer") test.send("pointerdown", 60, 2);
  else if (ending === "pointercancel" || ending === "lostpointercapture")
    test.send(ending, 60);
  test.send(
    "pointerup",
    ending === "below threshold" ? 90 : ending === "tap" ? 100 : 60,
  );
  expect(test.end).toHaveBeenCalledExactlyOnceWith(ending !== "tap", null);
  test.cancel();
});

it("does not suppress the first stationary click when a focused control blurs", () => {
  const composer = document.body.appendChild(
    document.createElement("textarea"),
  );
  composer.focus();
  const test = setup();
  // Native primary pointerdown transfers focus to the button after setup.
  test.button.focus();
  expect(test.end).not.toHaveBeenCalled();
  test.send("pointerup", 100);
  expect(test.end).toHaveBeenCalledExactlyOnceWith(false, null);
});

it("still cancels if the window actually loses focus", () => {
  const test = setup();
  window.dispatchEvent(new FocusEvent("blur"));
  test.send("pointerup", 100);
  expect(test.end).toHaveBeenCalledExactlyOnceWith(true, null);
});
