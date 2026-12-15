// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { observeAnchorMarkerTransform } from "./observe-anchor-marker-transform";

function marker() {
  const wrapper = document.createElement("div");
  const content = document.createElement("div");
  wrapper.append(content);
  return { wrapper, content };
}

afterEach(() => vi.unstubAllGlobals());

it("hints only intersecting marker wrappers and releases them on exit or unmount", () => {
  let notify!: (
    entries: { target: Element; isIntersecting: boolean }[],
  ) => void;
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  const created = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof notify) {
        created();
        notify = callback;
      }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    },
  );
  const first = marker();
  const second = marker();
  const stopFirst = observeAnchorMarkerTransform(first.content);
  const stopSecond = observeAnchorMarkerTransform(second.content);
  try {
    expect(created).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls).toEqual([[first.content], [second.content]]);
    expect(first.wrapper.style.willChange).toBe("");
    notify([
      { target: first.content, isIntersecting: true },
      { target: second.content, isIntersecting: false },
    ]);
    expect(first.wrapper.style.willChange).toBe("transform");
    expect(first.content.style.willChange).toBe("");
    expect(second.wrapper.style.willChange).toBe("");
    notify([{ target: first.content, isIntersecting: false }]);
    expect(first.wrapper.style.willChange).toBe("");
    notify([{ target: second.content, isIntersecting: true }]);
    expect(second.wrapper.style.willChange).toBe("transform");
  } finally {
    stopFirst?.();
    stopSecond?.();
  }
  expect(unobserve.mock.calls).toEqual([[first.content], [second.content]]);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(second.wrapper.style.willChange).toBe("");
  notify([{ target: second.content, isIntersecting: true }]);
  expect(second.wrapper.style.willChange).toBe("");
});

it("leaves the overlay unhinted if IntersectionObserver is unavailable", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const { wrapper, content } = marker();
  expect(observeAnchorMarkerTransform(content)).toBeUndefined();
  expect(wrapper.style.willChange).toBe("");
});
