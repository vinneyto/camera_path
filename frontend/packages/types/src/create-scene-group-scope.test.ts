import { expect, it } from "vitest";
import type { SceneObject } from "./api";
import { createSceneGroupScope } from "./create-scene-group-scope";

it("selects the outermost container, then exposes only the active group's own level", () => {
  const rows = [
    { id: "model", parent_id: "inner" },
    { id: "primitive", parent_id: "outer" },
    { id: "sibling", parent_id: null },
    { id: "outer", group: true, parent_id: "legacy" },
    { id: "legacy", parent_id: null },
    { id: "inner", group: true, parent_id: "outer" },
  ] as SceneObject[];
  const root = createSceneGroupScope(rows, []);
  expect(root.selectionId("model")).toBe("outer");
  expect(root.selectionId("primitive")).toBe("outer");
  expect(root.selectionId("legacy")).toBe("legacy");
  const outer = createSceneGroupScope(rows, ["outer"]);
  expect(outer.selectionId("model")).toBe("inner");
  expect(outer.selectionId("primitive")).toBe("primitive");
  expect(outer.selectionId("sibling")).toBeNull();
  expect(outer.selectionId("outer")).toBeNull();
  const inner = createSceneGroupScope(rows, ["outer", "inner"]);
  expect(inner.selectionId("model")).toBe("model");
  expect(inner.selectionId("primitive")).toBeNull();
  expect(createSceneGroupScope(rows, ["outer", "removed"]).path).toEqual([
    "outer",
  ]);
  expect(createSceneGroupScope(rows, ["inner"]).path).toEqual([]);
});
