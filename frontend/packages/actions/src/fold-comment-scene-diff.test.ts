import { describe, expect, it } from "vitest";
import type {
  CommentSceneDiff,
  CommentSceneProposal,
  LibraryAsset,
  SceneObject,
} from "@camera-path/types/api";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import { composeCommentSceneDiffs } from "./compose-comment-scene-diffs";
import { commentSceneProposalKey } from "./comment-scene-proposal-key";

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

it("keeps independent hit owners and fails closed on a surface composed by two drafts", () => {
  const control = { ...original, id: light, sort_order: 2 };
  const other = { ...original, id: skybox, sort_order: 3 };
  const saved = [original, control, other];
  const replacement: CommentSceneProposal = {
    pin_id: "pin-a",
    pin_ids: ["pin-a"],
    proposal_id: "a",
    revision: 3,
    state: "draft",
    receipt: null,
    operations: [
      {
        op: "update_model",
        object_id: original.id,
        changes: { asset: touched },
      },
    ],
  };
  const move: CommentSceneProposal = {
    pin_id: "pin-b",
    pin_ids: ["pin-b"],
    proposal_id: "b",
    revision: 4,
    state: "draft",
    receipt: null,
    operations: [
      {
        op: "update_model",
        object_id: other.id,
        changes: { position: [1, 0, 0] },
      },
    ],
  };
  const composed = composeCommentSceneDiffs(
    "project",
    saved,
    [move, replacement],
    assets,
    { beforePinId: "pin-b" },
  );
  expect([...composed.afterCommentSurfaces]).toEqual([
    [original.id, { proposalId: "a", revision: 3 }],
    [other.id, { proposalId: "b", revision: 4 }],
  ]);
  expect([...composed.beforeCommentSurfaces.keys()]).toEqual([original.id]);
  const mixed = composeCommentSceneDiffs(
    "project",
    saved,
    [
      replacement,
      {
        ...move,
        operations: [
          ...move.operations,
          {
            op: "update_model",
            object_id: original.id,
            changes: { position: [30, 0, 0] },
          },
        ],
      },
    ],
    assets,
  );
  expect(mixed.after.find(({ id }) => id === original.id)).toMatchObject({
    library_asset_file_id: touched.file_id,
    position: [30, 0, 0],
  });
  expect([...mixed.afterCommentSurfaces.keys()]).toEqual([other.id]);
  const legacy = {
    pin_id: replacement.pin_id,
    revision: replacement.revision,
    state: replacement.state,
    receipt: replacement.receipt,
    operations: replacement.operations,
  };
  expect(
    composeCommentSceneDiffs("project", saved, [legacy], assets)
      .afterCommentSurfaces.size,
  ).toBe(0);
});

describe("server-resolved structural proposals", () => {
  const matrix = [1, 0, 0, 0, 0.25, 1, 0, 0, 0, 0, 1, 0, 12, 4, -2, 1];
  const child = { ...original, id: "child", sort_order: 1, parent_id: parent };
  const independent = { ...original, id: "neighbor", sort_order: 2 };
  const canonical = [original, child, independent];
  const assets = new Map([
    [
      model.id,
      {
        ...model,
        files: [
          model.files[0]!,
          { ...model.files[1]!, format: "glb" as const },
        ],
      },
    ],
  ]);
  const group = {
    ...original,
    group: true,
    library_asset_id: null,
    library_asset_file_id: null,
    format: null,
    download_url: null,
  };
  const part = {
    ...original,
    id: newModel,
    sort_order: 3,
    parent_id: parent,
    local_matrix: matrix,
    position: [12, 4, -2] as SceneObject["position"],
    library_asset_file_id: "exact",
    download_url: null,
  };
  const projection = {
    scene_revision: 7,
    upserts: [
      part,
      group,
      { ...child, name: "mixed edit", download_url: null },
    ],
    removed_object_ids: [],
    required_files: [{ ...touched, format: "glb" as const }],
  };
  const structure: CommentSceneProposal = {
    pin_id: "a",
    proposal_id: "a",
    pin_ids: ["a"],
    revision: 1,
    state: "draft",
    receipt: null,
    operations: [
      { op: "decompose_glb", object_id: parent },
      {
        op: "update_model",
        object_id: child.id,
        changes: { name: "mixed edit" },
      },
    ],
    projection,
  };
  const options = { sceneEtag: '"7"', beforePinId: "a" };
  const edit = (object_id: string, pin_id = "b"): CommentSceneProposal => ({
    pin_id,
    proposal_id: pin_id,
    pin_ids: [pin_id],
    revision: 1,
    state: "draft",
    receipt: null,
    operations: [{ op: "update_model", object_id, changes: { name: "edit" } }],
  });

  it("retains a linked decomposition source; Before keeps the independent draft", () => {
    const result = composeCommentSceneDiffs(
      "project",
      canonical,
      [structure, edit(independent.id)],
      assets,
      { ...options, pinLinks: new Set([parent]) },
    );
    const expected = [
      group,
      { ...child, name: "mixed edit" },
      { ...independent, name: "edit" },
      { ...part, download_url: "/exact" },
    ];
    expect(result.after).toEqual(expected);
    expect(result.before).toEqual([original, child, expected[2]]);
    expect(result.afterPlacements.has(newModel)).toBe(true);
    expect(result.afterPlacements.has(parent)).toBe(false);
    expect(result.afterRecreatedIds.size).toBe(0);
    expect(result.standalone.get("a")?.objects).toEqual([
      group,
      expected[1],
      independent,
      expected[3],
    ]);
  });

  it("keeps canonical file ownership on a server-moved placement", () => {
    const moved = { ...child, local_matrix: matrix, download_url: null };
    const result = composeCommentSceneDiffs(
      "project",
      canonical,
      [
        {
          ...structure,
          projection: {
            ...projection,
            upserts: [part, group, moved],
          },
        },
      ],
      assets,
      options,
    );
    expect(result.after[1]).toEqual({ ...moved, download_url: "/primary" });
    expect(result.afterPlacements.has(child.id)).toBe(false);
  });

  it("keeps anchor additions atomic with a mixed structural projection", () => {
    const data = {
      label: "New anchor",
      surface_position: [1, 2, 3] as [number, number, number],
    };
    const mixed: CommentSceneProposal = {
      ...structure,
      operations: [{ op: "create_anchor", data }, ...structure.operations],
    };
    const compose = (proposal: CommentSceneProposal, available = assets) =>
      composeCommentSceneDiffs(
        "project",
        canonical,
        [proposal],
        available,
        options,
      );
    const result = compose(mixed);
    expect(result.afterAnchors).toEqual([
      {
        key: JSON.stringify([
          commentSceneProposalKey("project", "a", "a"),
          1,
          0,
        ]),
        data,
      },
    ]);
    expect(result.beforeAnchors).toEqual([]);
    expect(compose({ ...mixed, projection: null }).afterAnchors).toEqual([]);
    expect(compose(mixed, new Map()).afterAnchors).toEqual([]);
  });

  it("rejects stale, mismatched and unavailable deltas without running mixed operations", () => {
    const mixed = {
      ...structure,
      operations: [...structure.operations, ...edit(independent.id).operations],
    };
    const rejected = [
      { proposal: { ...mixed, projection: null }, assets, options },
      { proposal: mixed, assets, options: { sceneEtag: '"8"' } },
      { proposal: mixed, assets: new Map(), options },
      {
        proposal: mixed,
        assets: new Map([[model.id, model]]),
        options,
      },
    ];
    for (const candidate of rejected) {
      const result = composeCommentSceneDiffs(
        "project",
        canonical,
        [candidate.proposal],
        candidate.assets,
        candidate.options,
      );
      expect(result.after).toBe(canonical);
      expect(result.status.get("a")?.state).toBe("canonical-conflict");
    }
  });

  it("rejects overlapping lineage in either order and competing output slots and IDs", () => {
    const birth: CommentSceneProposal = {
      ...edit(independent.id),
      operations: [
        {
          op: "create_model",
          object_id: light,
          data: { name: "another", primitive: { type: "cube" } },
        },
      ],
    };
    for (const neighbor of [
      edit(child.id),
      birth,
      {
        ...birth,
        operations: [{ ...birth.operations[0]!, object_id: newModel }],
      },
    ]) {
      const result = composeCommentSceneDiffs(
        "project",
        canonical,
        [structure, neighbor],
        assets,
        options,
      );
      expect(result.status.get("b")?.state).toBe("preview-conflict");
    }
    const reverse = composeCommentSceneDiffs(
      "project",
      canonical,
      [structure, edit(child.id, "0")],
      assets,
      options,
    );
    expect(reverse.status.get("a")?.state).toBe("preview-conflict");
    expect(reverse.after.some(({ id }) => id === newModel)).toBe(false);
  });

  it("rejects an occupied proposed ID and a protected group removal", () => {
    const occupied: CommentSceneProposal = {
      ...structure,
      operations: [
        {
          op: "group_objects",
          object_id: independent.id,
          object_ids: [parent, child.id],
        },
      ],
    };
    const protectedRemoval: CommentSceneProposal = {
      ...structure,
      operations: [{ op: "ungroup_objects", object_id: parent }],
      projection: {
        ...projection,
        upserts: [],
        removed_object_ids: [parent],
        required_files: [],
      },
    };
    for (const [draft, reason] of [
      [occupied, "occupied"],
      [protectedRemoval, "linked"],
    ] as const) {
      const result = composeCommentSceneDiffs(
        "project",
        canonical,
        [draft],
        assets,
        {
          ...options,
          pinLinks: new Set([parent]),
        },
      );
      expect(result.after).toBe(canonical);
      expect(result.status.get("a")).toMatchObject({
        state: "canonical-conflict",
        reason: expect.stringContaining(reason),
      });
    }
  });

  it("marks an identical same-ID recreation even without a projected upsert", () => {
    const result = composeCommentSceneDiffs(
      "project",
      canonical,
      [
        {
          ...structure,
          operations: [
            ...structure.operations,
            { op: "delete_model", object_id: independent.id },
            {
              op: "create_model",
              object_id: independent.id,
              data: {
                name: independent.name,
                asset: { asset_id: "model", file_id: "primary" },
              },
            },
          ],
          projection: {
            ...projection,
            required_files: [
              ...projection.required_files,
              { asset_id: "model", file_id: "primary", format: "glb" },
            ],
          },
        },
      ],
      assets,
      options,
    );
    expect(result.afterRecreatedIds.has(independent.id)).toBe(true);
    expect(result.afterPlacements.has(independent.id)).toBe(true);
    expect(result.beforeRecreatedIds.size).toBe(0);
    expect(result.before.find(({ id }) => id === independent.id)).toBe(
      independent,
    );
  });
});

describe("ordered comment scene diff", () => {
  it("can edit non-TRS fields on a matrix-backed model, including its group parent", () => {
    const matrix = [1, 0, 0, 0, 0.25, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1];
    const model = { ...original, group: false, local_matrix: matrix };
    const group = {
      ...original,
      id: newModel,
      sort_order: 1,
      group: true,
      library_asset_id: null,
      library_asset_file_id: null,
      format: null,
      download_url: null,
    };
    const saved = [model, group];
    expect(
      foldCommentSceneDiff(
        "project",
        saved,
        [
          {
            op: "update_model",
            object_id: parent,
            changes: {
              name: "renamed",
              visible: false,
              asset: touched,
              parent_id: group.id,
            },
          },
        ],
        assets,
      ),
    ).toEqual([
      {
        ...model,
        name: "renamed",
        visible: false,
        parent_id: group.id,
        library_asset_file_id: "exact",
        format: "ply",
        download_url: "/exact",
      },
      group,
    ]);
    expect(
      foldCommentSceneDiff(
        "project",
        saved,
        [{ op: "delete_model", object_id: parent }],
        assets,
      ),
    ).toEqual([{ ...group, sort_order: 0 }]);
    expect(
      foldCommentSceneDiff(
        "project",
        [{ ...model, local_matrix: null }],
        [
          {
            op: "update_model",
            object_id: parent,
            changes: { position: [4, 5, 6] },
          },
        ],
        assets,
      )[0]?.position,
    ).toEqual([4, 5, 6]);
  });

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
  it("only presents anchors of admitted drafts on the chosen side", () => {
    const anchor = (label: string, x: number) => ({
      op: "create_anchor" as const,
      data: { label, surface_position: [x, 0, 0] as [number, number, number] },
    });
    const selected = draft("a", anchor("West", -2), anchor("East", 2));
    const independent = draft("b", anchor("Independent", 3));
    const conflicting = draft("c", anchor("Never display", 4), {
      op: "delete_model",
      object_id: newModel,
    });
    const result = composeCommentSceneDiffs(
      "project",
      [original],
      [independent, selected, conflicting],
      assets,
      { beforePinId: "a" },
    );
    expect(result.afterAnchors.map(({ data }) => data)).toEqual([
      ...selected.operations.map((op) => "data" in op && op.data),
      ...independent.operations.map((op) => "data" in op && op.data),
    ]);
    expect(result.beforeAnchors).toEqual(result.afterAnchors.slice(2));
    expect(result.status.get("c")?.state).toBe("canonical-conflict");
    expect(result.before).toEqual([original]);
    expect(result.after).toEqual([original]);
    expect(result.afterPlacements.size).toBe(0);
  });

  it("keeps a later independent write to the same panorama slot", () => {
    const set = {
      op: "set_skybox",
      object_id: skybox,
      asset: { asset_id: png.id, file_id: "png" },
    } as const;
    const result = composeCommentSceneDiffs(
      "project",
      [],
      [
        draft("a", { ...set, visible: false }),
        draft("b", { ...set, visible: true }),
      ],
      assets,
      { beforePinId: "a" },
    );
    expect(result.after).toMatchObject([
      { id: skybox, skybox: true, visible: true },
    ]);
    expect(result.before).toEqual(result.after);
    expect(result.afterPlacements.get(skybox)).toBe(
      JSON.stringify([commentSceneProposalKey("project", "a"), 1, 0]),
    );
    expect(result.beforePlacements.get(skybox)).toBe(
      JSON.stringify([commentSceneProposalKey("project", "b"), 1, 0]),
    );
  });

  it("rejects a whole later draft targeting a replacement while admitting an independent move", () => {
    const child = { ...original, id: newModel };
    const replace = draft(
      "a",
      { op: "delete_model", object_id: parent },
      create(parent),
    );
    const unsafe = draft(
      "b",
      {
        op: "update_model",
        object_id: child.id,
        changes: { name: "must not leak" },
      },
      {
        op: "update_model",
        object_id: parent,
        changes: { name: "renamed replacement" },
      },
    );
    const attach = draft("c", {
      op: "update_model",
      object_id: child.id,
      changes: { parent_id: parent },
    });
    const independent = draft("d", {
      op: "update_model",
      object_id: child.id,
      changes: { position: [9, 0, 0] },
    });
    const result = composeCommentSceneDiffs(
      "project",
      [original, child],
      [replace, unsafe, attach, independent],
      assets,
      { beforePinId: "a" },
    );
    expect(result.status.get("b")).toMatchObject({
      state: "preview-conflict",
      reason: expect.stringMatching(/^Operation 2:/),
    });
    expect(result.status.get("c")).toMatchObject({
      state: "preview-conflict",
      reason: expect.stringMatching(/^Operation 1:/),
    });
    expect(result.status.get("d")?.state).toBe("included");
    expect(result.afterRecreatedIds).toEqual(new Set([parent]));
    expect(result.beforeRecreatedIds.size).toBe(0);
    expect(result.after).toMatchObject([
      { id: child.id, name: "base", parent_id: null, position: [9, 0, 0] },
      { id: parent, name: "draft" },
    ]);
    expect(result.before).toMatchObject([
      { id: parent, name: "base" },
      { id: child.id, parent_id: null, position: [9, 0, 0] },
    ]);
  });

  it("checks a point-light position against the same lifetime, but allows the draft's own creation", () => {
    const saved = foldCommentSceneDiff("project", [], [ops[3]!], assets);
    const move: CommentSceneDiff["operations"][number] = {
      op: "update_light",
      object_id: light,
      changes: { position: [9, 0, 0] },
    };
    const result = composeCommentSceneDiffs(
      "project",
      saved,
      [
        draft("a", { op: "delete_light", object_id: light }, ops[3]!, ops[4]!),
        draft("b", move),
      ],
      assets,
    );
    expect(result.status.get("a")?.state).toBe("included");
    expect(result.status.get("b")?.state).toBe("preview-conflict");
    expect(result.after).toMatchObject([
      { id: light, name: "revised light", position: [2, 3, 2] },
    ]);
  });

  it("does not reinterpret a local transform in a different parent frame, but admits other fields", () => {
    const child: SceneObject = { ...original, id: newModel };
    const result = composeCommentSceneDiffs(
      "project",
      [original, child],
      [
        draft("a", {
          op: "update_model",
          object_id: child.id,
          changes: { parent_id: parent },
        }),
        draft("b", {
          op: "update_model",
          object_id: child.id,
          changes: { position: [9, 0, 0] },
        }),
        draft("c", {
          op: "update_model",
          object_id: child.id,
          changes: { name: "renamed" },
        }),
      ],
      assets,
    );
    expect(result.status.get("b")?.state).toBe("preview-conflict");
    expect(result.status.get("c")?.state).toBe("included");
    expect(result.after[1]).toMatchObject({
      name: "renamed",
      parent_id: parent,
      position: child.position,
    });
  });

  it("keeps C's unrelated move in Before when only C's delete depends on B", () => {
    const child: SceneObject = {
      ...original,
      id: newModel,
      position: [0, 0, 0],
    };
    const independent: SceneObject = {
      ...original,
      id: light,
      position: [0, 0, 0],
    };
    const saved = [original, child, independent];
    const attach = draft("a", {
      op: "update_model",
      object_id: child.id,
      changes: { parent_id: parent },
    });
    const detach = draft("b", {
      op: "update_model",
      object_id: child.id,
      changes: { parent_id: null },
    });
    const removeAndMove = draft(
      "c",
      { op: "delete_model", object_id: parent },
      {
        op: "update_model",
        object_id: independent.id,
        changes: { position: [9, 0, 0] },
      },
    );
    const rejected = draft("d", {
      op: "update_model",
      object_id: parent,
      changes: { name: "must not resurrect" },
    });
    const result = composeCommentSceneDiffs(
      "project",
      saved,
      [attach, detach, removeAndMove, rejected],
      assets,
      { beforePinId: "b" },
    );
    expect([...result.status.values()].map(({ state }) => state)).toEqual([
      "included",
      "included",
      "included",
      "preview-conflict",
    ]);
    expect(result.after).toMatchObject([
      { id: child.id, parent_id: null },
      { id: independent.id, position: [9, 0, 0] },
    ]);
    expect(result.before).toMatchObject([
      { id: parent, name: "base" },
      { id: child.id, parent_id: parent },
      { id: independent.id, position: [9, 0, 0] },
    ]);
  });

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
