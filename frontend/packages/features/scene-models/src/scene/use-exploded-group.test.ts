// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { Vector2 } from "three";
import { expect, it } from "vitest";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { SceneObject } from "@camera-path/types/api";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { useExplodedGroup } from "./use-exploded-group";

it("latches a pending direct part's first geometry reference without rebasing the held view", () => {
  const objects = ["group", "left", "right", "pending"].map(
    (id, sort_order): SceneObject => ({
      id,
      name: id,
      project_id: "fixture",
      parent_id: sort_order ? "group" : null,
      group: sort_order === 0,
      visible: true,
      sort_order,
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      scale: [1, 1, 1],
      format: sort_order ? "glb" : null,
      download_url: null,
      library_asset_id: null,
      library_asset_file_id: null,
      primitive: null,
    }),
  );
  const path = ["group"];
  const scope = createSceneGroupScope(objects, path);
  const bounds = (
    right: number,
    pending?: number,
  ): Record<string, SceneSurfaceBounds> => ({
    left: { center: [-2, 0, 0], radius: 1 },
    right: { center: [right, 0, 0], radius: 1 },
    ...(pending !== undefined && {
      pending: { center: [pending, 0, 0], radius: 1 },
    }),
  });
  const { result, rerender } = renderHook(
    ({ ready, suspended }) =>
      useExplodedGroup(
        objects,
        suspended ? null : scope,
        path,
        ready,
        !suspended,
      ),
    { initialProps: { ready: bounds(2), suspended: false } },
  );
  act(() =>
    result.current.setPose({ offset: new Vector2(1, 0), dragging: true }),
  );
  const center = result.current.center;
  expect(center?.x).toBe(0);
  expect(result.current.offsets?.has("pending")).toBe(false);
  rerender({ ready: bounds(6, 4), suspended: false });
  expect(result.current.center).toBe(center);
  expect(result.current.offsets?.get("right")?.x).toBe(2);
  expect(result.current.offsets?.get("pending")?.x).toBe(4);
  act(() =>
    result.current.setPose({ offset: new Vector2(1, 0), dragging: false }),
  );
  rerender({ ready: bounds(6, 8), suspended: true });
  expect(result.current.offsets).toBeUndefined();
  rerender({ ready: bounds(6, 8), suspended: false });
  expect(result.current.center).toBe(center);
  expect(result.current.offsets?.get("pending")?.x).toBe(4);
  act(() => result.current.setPose(null));
  expect(result.current.center?.x).toBe(3);
  expect(result.current.offsets).toBeUndefined();
});
