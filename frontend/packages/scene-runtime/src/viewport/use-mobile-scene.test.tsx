// @vitest-environment happy-dom

import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useMobileScene } from "./use-mobile-scene";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["narrow mouse-only desktop", 600, false, false, false],
  ["touch phone", 390, true, true, true],
  ["hybrid with a mouse as its primary pointer", 900, true, false, true],
  ["wide touch desktop", 1280, true, true, false],
] as const)("detects %s", (_name, width, touch, primaryCoarse, expected) => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media.split(",").some((clause) => {
      const max = Number(/width < (\d+)px/.exec(clause)?.[1]);
      const coarse = clause.includes("any-pointer: coarse")
        ? touch
        : !clause.includes("pointer: coarse") || primaryCoarse;
      return width < max && coarse;
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const { result } = renderHook(useMobileScene);
  expect(result.current).toBe(expected);
});
