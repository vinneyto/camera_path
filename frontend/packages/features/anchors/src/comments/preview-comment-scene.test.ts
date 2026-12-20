import type { CommentSceneCommit, SceneObject } from "@camera-path/types/api";
import { expect, it } from "vitest";
import { previewCommentScene } from "./preview-comment-scene";

const object: SceneObject = {
  id: "cube",
  project_id: "project",
  name: "Cube",
  parent_id: null,
  sort_order: 0,
  visible: true,
  position: [3, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  format: null,
  download_url: null,
  library_asset_id: null,
  library_asset_file_id: null,
  primitive: '{"type":"cube"}',
};

function commit(
  id: string,
  inverse: CommentSceneCommit["inverse"],
): CommentSceneCommit {
  return { id, message_id: id, published_revision: 1, forward: [], inverse };
}

it("recomputes both directions from the canonical scene, respecting inverse array order", () => {
  const unrelated = {
    ...object,
    id: "unrelated",
    sort_order: 1,
    name: "Other thread's cube",
  };
  const canonical = [object, unrelated];
  const commits = [
    commit("first", []),
    commit("middle", [
      { op: "update", object_id: "cube", changes: { position: [1, 0, 0] } },
    ]),
    commit("tip", [
      { op: "update", object_id: "cube", changes: { position: [99, 0, 0] } },
      { op: "update", object_id: "cube", changes: { position: [2, 0, 0] } },
    ]),
  ];
  const snapshot = JSON.stringify(canonical);
  for (const [target, x] of [
    ["middle", 2],
    ["first", 1],
    ["middle", 2],
    ["tip", 3],
  ] as const) {
    const preview = previewCommentScene(
      "project",
      canonical,
      commits,
      target,
      [],
      [],
    );
    expect(preview[0].position[0]).toBe(x);
    expect(preview[1]).toEqual(unrelated);
    expect(JSON.stringify(canonical)).toBe(snapshot);
  }
});

it("restores exact non-primary file, parent, and captured insertion position capped to length", () => {
  const commits = [
    commit("base", []),
    commit("newer", [
      {
        op: "create",
        object_id: "old-model",
        data: {
          name: "Restored model",
          parent_id: "cube",
          sort_order: 17,
          asset: { asset_id: "asset", file_id: "non-primary" },
        },
      },
    ]),
  ];
  const assets = [
    {
      id: "asset",
      status: "ready",
      files: [
        { id: "primary", format: "ply", download_url: "/wrong", size_bytes: 1 },
        {
          id: "non-primary",
          format: "glb",
          download_url: "/exact",
          size_bytes: 1,
        },
      ],
    },
  ] as const;
  expect(
    previewCommentScene("project", [object], commits, "base", assets, [])[1],
  ).toMatchObject({
    id: "old-model",
    parent_id: "cube",
    sort_order: 1,
    library_asset_id: "asset",
    library_asset_file_id: "non-primary",
    download_url: "/exact",
    format: "glb",
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
  });
  expect(() =>
    previewCommentScene(
      "project",
      [object],
      commits,
      "base",
      [{ ...assets[0], files: [assets[0].files[0]] }],
      [],
    ),
  ).toThrow(/non-primary/);
});

it("does not offer partial previews for missing targets, invalid parents, or referenced deletions", () => {
  const child = { ...object, id: "child", sort_order: 1, parent_id: "cube" };
  const inverse = (operation: CommentSceneCommit["inverse"][number]) => [
    commit("base", []),
    commit("newer", [operation]),
  ];
  expect(() =>
    previewCommentScene(
      "project",
      [object],
      inverse({ op: "delete", object_id: "missing" }),
      "base",
      [],
      [],
    ),
  ).toThrow(/missing/);
  expect(() =>
    previewCommentScene(
      "project",
      [object, child],
      inverse({
        op: "update",
        object_id: "cube",
        changes: { parent_id: "child" },
      }),
      "base",
      [],
      [],
    ),
  ).toThrow(/cycle/);
  const deletion = inverse({ op: "delete", object_id: "cube" });
  expect(() =>
    previewCommentScene("project", [object, child], deletion, "base", [], []),
  ).toThrow(/child/);
  expect(() =>
    previewCommentScene("project", [object], deletion, "base", [], ["cube"]),
  ).toThrow(/comment pin/);
});
