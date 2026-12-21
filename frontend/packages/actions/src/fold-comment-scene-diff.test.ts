import { describe, expect, it } from "vitest";
import type {
  CommentSceneDiff,
  LibraryAsset,
  SceneObject,
} from "@camera-path/types/api";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import { composeCommentSceneDiffs } from "./compose-comment-scene-diffs";

const parent = "94668708-ad65-4c5f-8003-12fea73a048a";
const newModel = "5767d722-605e-4e56-a29e-3b842b2c4ae4";
const light = "984376fc-66b2-405a-84c2-9fb0b4a152f1";
const skybox = "00ed14f8-64d3-4f5c-bb6c-cc4ca138dd12";
const touched = { asset_id: "model", file_id: "exact" };
const original: SceneObject = {
  id: parent,
  project_id: "project",
  name: "base",
  sort_order: 0,
  library_asset_id: "model",
  library_asset_file_id: "primary",
  parent_id: null,
  download_url: "/primary",
  format: "glb",
  visible: true,
  position: [1, 2, 3],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
};
const model: LibraryAsset = {
  id: "model",
  name: "model",
  primary_file_id: "primary",
  status: "ready",
  format: "glb",
  created_at: "",
  tags: [],
  size_bytes: 10,
  default_offset: [6, 6, 6],
  default_rotation_deg: [42, 0, 0],
  default_scale: 6,
  files: [
    { id: "primary", format: "glb", size_bytes: 10, download_url: "/primary" },
    { id: "exact", format: "ply", size_bytes: 4, download_url: "/exact" },
  ],
};
const png: LibraryAsset = {
  ...model,
  id: "panorama",
  format: "png",
  primary_file_id: "png",
  files: [{ id: "png", format: "png", size_bytes: 1, download_url: "/png" }],
};
const ops: CommentSceneDiff["operations"] = [
  {
    op: "create_model",
    object_id: newModel,
    data: { name: "new", asset: touched, parent_id: parent },
  },
  {
    op: "update_model",
    object_id: newModel,
    changes: { parent_id: null, quaternion: [0, 0, 1e308, 1e308] },
  },
  {
    op: "update_model",
    object_id: parent,
    changes: { asset: touched, visible: false },
  },
  {
    op: "create_light",
    object_id: light,
    data: {
      name: "new light",
      light: {
        type: "point",
        color: "#ffffff",
        intensity: 1,
        cast_shadow: false,
      },
    },
  },
  { op: "update_light", object_id: light, changes: { name: "revised light" } },
  { op: "delete_model", object_id: parent },
  {
    op: "set_skybox",
    object_id: skybox,
    asset: { asset_id: "panorama", file_id: "png" },
    visible: false,
  },
];
const assets = new Map([
  [model.id, model],
  [png.id, png],
]);

describe("ordered comment scene diff", () => {
  it("keeps the mounted source URL for the same file, not for a replacement", () => {
    const same = { asset_id: "model", file_id: "primary" };
    const canonical = { ...original, download_url: "/old-signature" };
    expect(
      foldCommentSceneDiff(
        "project",
        [canonical],
        [{ op: "update_model", object_id: parent, changes: { asset: same } }],
        assets,
      )[0]?.download_url,
    ).toBe("/old-signature");
    expect(
      foldCommentSceneDiff("project", [canonical], [ops[2]!], assets)[0]
        ?.download_url,
    ).toBe("/exact");
  });
  it("uses exact files, project defaults and normalized transforms without mutating Before", () => {
    const before = Object.freeze([Object.freeze(original)]);
    const after = foldCommentSceneDiff("project", before, ops, assets);
    expect(after.map(({ id, sort_order }) => [id, sort_order])).toEqual([
      [newModel, 0],
      [light, 1],
      [skybox, 2],
    ]);
    expect(after[0]).toMatchObject({
      parent_id: null,
      download_url: "/exact",
      format: "ply",
      position: [0, 0, 0],
      scale: [1, 1, 1],
    });
    expect(after[0]?.quaternion[2]).toBeCloseTo(Math.SQRT1_2);
    expect(after[0]?.quaternion[3]).toBeCloseTo(Math.SQRT1_2);
    expect(after[1]).toMatchObject({
      name: "revised light",
      position: [2, 3, 2],
    });
    expect(after[2]).toMatchObject({
      name: "Skybox",
      skybox: true,
      download_url: "/png",
      visible: false,
    });
    expect(before[0]).toMatchObject({
      visible: true,
      format: "glb",
      library_asset_file_id: "primary",
      sort_order: 0,
    });
  });

  it("keeps omitted transforms and rejects the whole draft when a later operation has an invalid parent", () => {
    const before = [original];
    expect(() =>
      foldCommentSceneDiff(
        "project",
        before,
        [
          ops[0]!,
          {
            op: "update_model",
            object_id: parent,
            changes: { parent_id: newModel },
          },
        ],
        assets,
      ),
    ).toThrow(/parent|cycle/i);
    expect(() =>
      foldCommentSceneDiff(
        "project",
        before,
        [ops[0]!, { op: "delete_model", object_id: parent }],
        assets,
      ),
    ).toThrow(/child/i);
    expect(
      foldCommentSceneDiff("project", before, [ops[2]!], assets)[0],
    ).toMatchObject({
      position: [1, 2, 3],
      parent_id: null,
      name: "base",
      download_url: "/exact",
    });
    expect(before).toEqual([original]);
  });

  it("does not fall back to another file or an unready or wrong asset", () => {
    for (const asset of [
      { ...model, files: [model.files[0]!] },
      { ...model, status: "pending" as const },
      { ...model, id: "substitute" },
    ]) {
      expect(() =>
        foldCommentSceneDiff(
          "project",
          [original],
          [ops[0]!],
          new Map([[model.id, asset]]),
        ),
      ).toThrow(/file|ready/i);
    }
  });

  it("rejects light subtype changes, wrong skybox IDs and observed pin links", () => {
    expect(() =>
      foldCommentSceneDiff(
        "project",
        [original],
        [
          ops[3]!,
          {
            op: "update_light",
            object_id: light,
            changes: {
              light: { type: "ambient", color: "#ffffff", intensity: 1 },
            },
          },
        ],
        assets,
      ),
    ).toThrow(/type/i);
    expect(() =>
      foldCommentSceneDiff(
        "project",
        [original],
        [{ op: "set_skybox", object_id: parent, asset: null }],
        assets,
      ),
    ).toThrow(/skybox/i);
    expect(() =>
      foldCommentSceneDiff(
        "project",
        [original],
        [{ op: "delete_model", object_id: parent }],
        assets,
        new Set([parent]),
      ),
    ).toThrow(/comment/i);
  });
});

const draft = (pin_id: string, ...operations: CommentSceneDiff["operations"]) =>
  ({ pin_id, state: "draft", revision: 1, operations, receipt: null }) as const;
const create = (object_id: string): CommentSceneDiff["operations"][number] => ({
  op: "create_model",
  object_id,
  data: { name: "draft", primitive: { type: "cube" } },
});

describe("combined pending comment scene diffs", () => {
  it("replays stable pin order; Before removes only the selected accepted proposal", () => {
    const saved = Object.freeze([Object.freeze(original)]);
    const selection = draft("b", create(newModel));
    const earlier = draft("A", {
      op: "update_model",
      object_id: parent,
      changes: { name: "earlier" },
    });
    const later = draft("z", {
      op: "update_model",
      object_id: parent,
      changes: { name: "later" },
    });
    const competing = draft("c", create(newModel));
    const proposals = Object.freeze([later, competing, selection, earlier]);
    const result = composeCommentSceneDiffs(
      "project",
      saved,
      proposals,
      assets,
      { beforePinId: "b" },
    );
    expect(result.after.map(({ id, name }) => [id, name])).toEqual([
      [parent, "later"],
      [newModel, "draft"],
    ]);
    expect(result.before.map(({ id, name }) => [id, name])).toEqual([
      [parent, "later"],
    ]);
    expect([...result.status.keys()]).toEqual(["A", "b", "c", "z"]);
    expect(result.status.get("c")).toMatchObject({
      state: "preview-conflict",
      reason: expect.stringMatching(/ID/),
    });
    expect(
      composeCommentSceneDiffs(
        "project",
        saved,
        [...proposals].reverse(),
        assets,
        { beforePinId: "b" },
      ),
    ).toEqual(result);
    expect(saved).toEqual([original]);
  });

  it("drops a whole diff after its valid prefix and recomputes when a deletion is gone", () => {
    const deletion = draft("a", { op: "delete_model", object_id: parent });
    const conflicted = draft("b", create(newModel), {
      op: "update_model",
      object_id: parent,
      changes: { name: "updated" },
    });
    const independent = draft("c", ops[3]!);
    const sameId = draft("d", create(newModel));
    const result = composeCommentSceneDiffs(
      "project",
      [original],
      [deletion, conflicted, independent, sameId],
      assets,
    );
    expect(result.after.map(({ id }) => id)).toEqual([light, newModel]);
    expect(result.status.get("b")).toMatchObject({
      state: "preview-conflict",
      reason: expect.stringMatching(/Operation 2/),
    });
    expect(result.status.get("c")?.state).toBe("included");
    // The failed prefix must leave neither an object nor a claimed placement ID.
    expect(result.status.get("d")?.state).toBe("included");
    const latest = composeCommentSceneDiffs(
      "project",
      [original],
      [conflicted, independent, sameId],
      assets,
    );
    expect(latest.status.get("b")).toEqual({ state: "included", revision: 1 });
    expect(latest.status.get("d")?.state).toBe("preview-conflict");
    expect(latest.after.map(({ id }) => id)).toEqual([parent, newModel, light]);
    const protectedResult = composeCommentSceneDiffs(
      "project",
      [original],
      [deletion],
      assets,
      { pinLinks: new Set([parent]) },
    );
    expect(protectedResult.status.get("a")?.state).toBe("canonical-conflict");
    expect(protectedResult.after).toEqual([original]);
  });

  it("never admits an independently invalid draft that another draft makes possible", () => {
    const createParent = draft("a", create(newModel));
    const updateParent = draft("b", {
      op: "update_model",
      object_id: newModel,
      changes: { name: "not independently applicable" },
    });
    const latest = composeCommentSceneDiffs(
      "project",
      [original],
      [updateParent, createParent],
      assets,
    );
    expect(latest.status.get("b")?.state).toBe("canonical-conflict");
    expect(latest.after[1]?.name).toBe("draft");
    const [newSaved] = foldCommentSceneDiff(
      "project",
      [],
      createParent.operations,
      assets,
    );
    const afterApply = composeCommentSceneDiffs(
      "project",
      [newSaved!],
      [updateParent],
      assets,
    );
    expect(afterApply.status.get("b")?.state).toBe("included");
    expect(afterApply.after[0]?.name).toBe("not independently applicable");
  });

  it("never overlays a terminal state or receipt, even with cached operations", () => {
    const proposal = draft("a", create(newModel));
    const receipt = {
      revision: 1,
      reviewed_scene_revision: 10,
      applied_scene_revision: 11,
    };
    const result = composeCommentSceneDiffs(
      "project",
      [original],
      [
        { ...proposal, state: "applied" },
        { ...proposal, pin_id: "b", receipt },
        { ...proposal, pin_id: "c", state: "none", revision: 0 },
      ],
      assets,
    );
    expect(result.status.size).toBe(0);
    expect(result.after).toEqual([original]);
  });
});
