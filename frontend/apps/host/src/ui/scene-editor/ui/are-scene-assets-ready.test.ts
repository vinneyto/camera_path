import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";
import { resolveViewportTimelineVisibility } from "@camera-path/scene-runtime/viewport/resolve-viewport-timeline-visibility";
import { composeTimelinePresentation } from "@camera-path/trajectory-math";
import { evaluateTimelineVisibility } from "@camera-path/trajectory-math/lib/evaluate-timeline-visibility";
import { expect, it } from "vitest";
import { areSceneAssetsReady } from "./are-scene-assets-ready";

it("requires a keyed Show's nested asset, not the independently hidden sibling", () => {
  const object = {
    project_id: "project",
    name: "Fixture",
    sort_order: 0,
    format: null,
    library_asset_id: null,
    library_asset_file_id: null,
    download_url: null,
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    visible: true,
  } satisfies Omit<SceneObject, "id" | "parent_id">;
  const side: ScenePresentation = {
    objects: [
      { ...object, id: "parent", parent_id: null, group: true, visible: false },
      { ...object, id: "nested", parent_id: "parent", group: true },
      { ...object, id: "target", parent_id: "nested", format: "glb" },
      {
        ...object,
        id: "hidden",
        parent_id: "nested",
        visible: false,
        format: "glb",
      },
    ],
  };
  const source = {
    revision: 3,
    tracks: [
      {
        property: "visible",
        enabled: true,
        target: { kind: "group", id: "parent" },
        keys: [{ id: "show", time_seconds: 2, value: true }],
      },
    ],
  } as const;
  const sample = (elapsed: number) =>
    resolveViewportTimelineVisibility(
      side.objects,
      composeTimelinePresentation(
        evaluateTimelineVisibility(source, elapsed) ?? [],
      ),
    );
  expect(areSceneAssetsReady(side, {}, false)).toBe(true);
  expect(areSceneAssetsReady(side, {}, false, sample(1.99))).toBe(true);
  const shown = sample(2);
  expect(Object.fromEntries(shown)).toEqual({
    parent: true,
    nested: true,
    target: true,
    hidden: false,
  });
  expect(areSceneAssetsReady(side, {}, false, shown)).toBe(false);
  expect(areSceneAssetsReady(side, { target: {} }, false, shown)).toBe(true);
  expect(side.objects[0]?.visible).toBe(false);
});
