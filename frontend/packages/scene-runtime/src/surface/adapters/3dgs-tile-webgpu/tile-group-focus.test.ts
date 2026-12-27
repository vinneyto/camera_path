import { GROUP_FOCUS_OUTSIDE_LAYER } from "@camera-path/render-pipeline";
import { Group } from "three";
import { expect, it } from "vitest";
import { TileGroupFocus } from "./tile-group-focus";

it("updates the transient outside table only when a live layer membership changes", () => {
  const focus = new TileGroupFocus();
  const inside = Object.assign(new Group(), { objectId: 0 });
  const outside = Object.assign(new Group(), { objectId: 600 });
  outside.layers.enable(GROUP_FOCUS_OUTSIDE_LAYER);
  const clouds = [inside, outside];
  try {
    expect(focus.sync(clouds, false)).toBe(false);
    expect(focus.sync(clouds, true)).toBe(true);
    expect(focus.sync(clouds, true)).toBe(false);
    expect(focus.sync([inside], true)).toBe(true);
    expect(focus.sync(clouds, true)).toBe(true);
    expect(focus.sync(clouds, false)).toBe(true);
    expect(focus.sync(clouds, false)).toBe(false);
    expect(outside.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER)).toBe(true);
    expect(inside.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER)).toBe(false);
  } finally {
    focus.dispose();
  }
});
