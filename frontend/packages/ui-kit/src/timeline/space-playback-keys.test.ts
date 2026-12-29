import { describe, expect, it } from "vitest";
import { spacePlaybackKeys } from "./space-playback-keys";

describe("spacePlaybackKeys", () => {
  it("only moves nearby centers, preserving isolated keys and both rail ends", () => {
    const xs = [0, 60, 62, 120, 200];
    expect(spacePlaybackKeys(xs, 200)).toEqual([0, 49, 73, 120, 200]);
    expect(xs).toEqual([0, 60, 62, 120, 200]);
    expect(spacePlaybackKeys([0, 24, 48], 48)).toEqual([0, 24, 48]);
  });

  it("resolves exactly coincident pairs at either rail edge and fits a narrow rail", () => {
    expect(spacePlaybackKeys([0, 0, 100, 100], 100)).toEqual([0, 24, 76, 100]);
    expect(spacePlaybackKeys([8, 8], 16)).toEqual([0, 16]);
    expect(spacePlaybackKeys([0, 0], 0)).toEqual([0, 0]);
  });

  it.each([
    [100, [0, ...Array<number>(16).fill(40), 100]],
    [14, Array<number>(25).fill(0)],
    [420, [14, 14, ...Array.from({ length: 30 }, (_, i) => 16 + i * 13)]],
  ] as const)(
    "keeps every center ordered and limits nudges on a %spx rail",
    (width, xs) => {
      const nudge = spacePlaybackKeys(xs, width);
      expect(nudge).toHaveLength(xs.length);
      for (const [index, x] of nudge.entries()) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(width);
        expect(Math.abs(x - xs[index])).toBeLessThanOrEqual(24.000001);
        if (index > 0) expect(x).toBeGreaterThan(nudge[index - 1]);
      }
    },
  );
});
