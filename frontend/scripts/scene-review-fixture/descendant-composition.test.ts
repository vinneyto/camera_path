import type { CommentSceneProposal, SceneObject } from "@camera-path/types/api";
import { describe, expect, it } from "vitest";
import { composeCommentSceneDiffs } from "../../packages/actions/src/compose-comment-scene-diffs";
import { foldCommentSceneDiff } from "../../packages/actions/src/fold-comment-scene-diff";
import { resolveSceneObjectTransforms } from "../../packages/features/scene-models/src/scene/resolve-scene-object-transforms";

type Operation = CommentSceneProposal["operations"][number];
type Changes = Extract<Operation, { op: "update_model" }>["changes"];

function model(
  id: string,
  parent_id: string | null,
  x: number,
  sort_order: number,
): SceneObject {
  return {
    id,
    project_id: "project",
    name: id,
    sort_order,
    visible: true,
    library_asset_id: null,
    library_asset_file_id: null,
    download_url: null,
    format: null,
    primitive: '{"type":"cube"}',
    light: null,
    skybox: false,
    parent_id,
    position: [x, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
  };
}

const canonical = [
  model("parent", null, 2, 0),
  model("child", "parent", 1, 1),
  model("grandchild", "child", 1, 2),
  model("independent", null, 10, 3),
];
const assets = new Map();
const update = (object_id: string, changes: Changes): Operation => ({
  op: "update_model",
  object_id,
  changes,
});
const draft = (
  pin_id: string,
  ...operations: Operation[]
): CommentSceneProposal => ({
  pin_id,
  state: "draft",
  revision: 1,
  receipt: null,
  operations,
});
const addChild: Operation = {
  op: "create_model",
  object_id: "10000000-0000-4000-8000-000000000001",
  data: { name: "new child", primitive: { type: "cube" }, parent_id: "child" },
};

function transform(scene: readonly SceneObject[], id: string) {
  const { matrix, visible } = resolveSceneObjectTransforms(scene).get(id)!;
  return { x: matrix.elements[12], visible };
}

describe("exact historical comparison with inherited model effects", () => {
  it.each<{
    label: string;
    selected: Changes;
    neighbor: Operation;
    after: { x: number; visible: boolean };
  }>([
    {
      label: "detach a child of a hidden parent",
      selected: { visible: false },
      neighbor: update("child", { parent_id: null }),
      after: { x: 4, visible: false },
    },
    {
      label: "remove a hidden grandchild",
      selected: { visible: false },
      neighbor: { op: "delete_model", object_id: "grandchild" },
      after: { x: 4, visible: false },
    },
    {
      label: "add a child beneath a hidden grandchild's branch",
      selected: { visible: false },
      neighbor: addChild,
      after: { x: 4, visible: false },
    },
    {
      label: "reparent another model into the moved subtree",
      selected: { position: [5, 0, 0] },
      neighbor: update("independent", { parent_id: "grandchild" }),
      after: { x: 7, visible: true },
    },
    {
      label: "shift a descendant of a moved parent",
      selected: { position: [5, 0, 0] },
      neighbor: update("grandchild", { position: [9, 0, 0] }),
      after: { x: 7, visible: true },
    },
    {
      label: "hide a descendant of a moved parent",
      selected: { position: [5, 0, 0] },
      neighbor: update("child", { visible: false }),
      after: { x: 7, visible: true },
    },
  ])("excludes a draft that would $label", ({ selected, neighbor, after }) => {
    const exact = {
      ...draft("selected", update("parent", selected)),
      versionId: "v1",
    };
    const conflict = draft(
      "conflict",
      neighbor,
      update("independent", { name: "atomic" }),
    );
    const compatible = draft(
      "compatible",
      update("independent", { position: [11, 0, 0] }),
      update("grandchild", { name: "renamed" }),
    );
    expect(
      composeCommentSceneDiffs(
        "project",
        canonical,
        [conflict],
        assets,
      ).status.get("conflict")?.state,
    ).toBe("included");
    const result = composeCommentSceneDiffs(
      "project",
      canonical,
      [conflict, compatible],
      assets,
      { exact },
    );
    expect(transform(result.before, "grandchild")).toEqual({
      x: 4,
      visible: true,
    });
    expect(transform(result.after, "grandchild")).toEqual(after);
    expect(
      transform(
        foldCommentSceneDiff("project", canonical, exact.operations, assets),
        "grandchild",
      ),
    ).toEqual(after);
    for (const scene of [result.before, result.after]) {
      expect(scene.map(({ id, parent_id }) => [id, parent_id])).toEqual(
        canonical.map(({ id, parent_id }) => [id, parent_id]),
      );
      expect(transform(scene, "independent")).toEqual({ x: 11, visible: true });
      expect(scene.find(({ id }) => id === "independent")?.name).toBe(
        "independent",
      );
      expect(scene.find(({ id }) => id === "grandchild")?.name).toBe("renamed");
    }
    expect(result.status.get("conflict")?.state).toBe("preview-conflict");
    expect(result.status.get("compatible")?.state).toBe("included");
  });

  it.each<Changes>([{ name: "renamed" }, { visible: false }])(
    "keeps a descendant's local position edit independent of %j",
    (changes) => {
      const exact = {
        ...draft("selected", update("parent", changes)),
        versionId: "v1",
      };
      const neighbor = draft(
        "neighbor",
        update("child", { position: [3, 0, 0] }),
      );
      const result = composeCommentSceneDiffs(
        "project",
        canonical,
        [neighbor],
        assets,
        { exact },
      );
      expect(result.status.get("neighbor")?.state).toBe("included");
      expect(transform(result.before, "grandchild")).toEqual({
        x: 6,
        visible: true,
      });
      expect(transform(result.after, "grandchild")).toEqual({
        x: 6,
        visible: changes.visible ?? true,
      });
    },
  );
});
