// @vitest-environment happy-dom

import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useCommandPaletteViewport } from "./use-command-palette-viewport";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps the scrollable list above the keyboard and follows visual viewport panning", () => {
  const viewport = Object.assign(new EventTarget(), {
    height: 600,
    offsetTop: 0,
  });
  vi.stubGlobal("visualViewport", viewport);

  const root = document.createElement("div");
  const list = document.createElement("div");
  const offset = () =>
    parseFloat(root.style.getPropertyValue("--command-palette-offset")) || 0;
  const listHeight = () =>
    root.style.getPropertyValue("--command-palette-list-height");
  root.getBoundingClientRect = () => new DOMRect(12, 100 + offset());
  list.getBoundingClientRect = () => new DOMRect(12, 150 + offset());

  const { unmount } = renderHook(() =>
    useCommandPaletteViewport(true, { current: root }, { current: list }),
  );
  expect(offset()).toBe(0);
  expect(listHeight()).toBe("442px");

  viewport.height = 230;
  viewport.dispatchEvent(new Event("resize"));
  expect(offset()).toBe(0);
  expect(listHeight()).toBe("72px");

  viewport.offsetTop = 190;
  viewport.dispatchEvent(new Event("scroll"));
  viewport.dispatchEvent(new Event("scroll"));
  expect(offset()).toBe(98);
  expect(listHeight()).toBe("164px");

  unmount();
  viewport.dispatchEvent(new Event("resize"));
  expect(listHeight()).toBe("");
});
