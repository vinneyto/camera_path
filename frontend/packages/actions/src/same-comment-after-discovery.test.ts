import type {
  CommentSceneProposal,
  PendingCommentSceneDiffs,
} from "@camera-path/types/api";
import { expect, it } from "vitest";
import { sameCommentAfterDiscovery } from "./same-comment-after-discovery";

const structural: CommentSceneProposal = {
  pin_id: "old-pin",
  pin_ids: ["old-pin", "peer"],
  proposal_id: "proposal-a",
  revision: 1,
  state: "draft",
  receipt: null,
  operations: [{ op: "decompose_glb", object_id: "group" }],
  projection: {
    scene_revision: 7,
    removed_object_ids: ["group"],
    upserts: [],
    required_files: [{ asset_id: "library", file_id: "exact", format: "glb" }],
  },
};
const second: CommentSceneProposal = {
  pin_id: "other-pin",
  pin_ids: ["other-pin"],
  proposal_id: "proposal-b",
  revision: 2,
  state: "draft",
  receipt: null,
  operations: [
    {
      op: "update_model",
      object_id: "model",
      changes: { name: "independent" },
    },
  ],
};
const baseline: PendingCommentSceneDiffs = {
  scene_revision: 7,
  proposals: [structural, second],
  protected_object_ids: ["one", "two"],
};
const restamped = {
  ...structural,
  projection: { ...structural.projection!, scene_revision: 8 },
};
const successor: PendingCommentSceneDiffs = {
  ...baseline,
  scene_revision: 8,
  proposals: [second, restamped],
};

it("accepts independent proposal order and revision-only projection restamps separately and together", () => {
  expect(
    sameCommentAfterDiscovery(
      "project",
      baseline,
      { ...baseline, proposals: [second, structural] },
      undefined,
      undefined,
    ),
  ).toBe(true);
  expect(
    sameCommentAfterDiscovery(
      "project",
      baseline,
      { ...successor, proposals: [restamped, second] },
      undefined,
      undefined,
    ),
  ).toBe(true);
  expect(
    sameCommentAfterDiscovery(
      "project",
      baseline,
      successor,
      undefined,
      undefined,
    ),
  ).toBe(true);
});

it("accepts an exact newly linked peer through a rotated representative without changing its proposal", () => {
  const added = {
    ...restamped,
    pin_id: "new-pin",
    pin_ids: ["new-pin", "peer", "old-pin"],
  };
  const next = { ...successor, proposals: [second, added] };
  expect(
    sameCommentAfterDiscovery(
      "project",
      baseline,
      next,
      structural.proposal_id,
      "new-pin",
    ),
  ).toBe(true);
  expect(
    sameCommentAfterDiscovery(
      "project",
      baseline,
      next,
      structural.proposal_id,
      "other-new-pin",
    ),
  ).toBe(false);
  expect(
    sameCommentAfterDiscovery("project", baseline, next, undefined, undefined),
  ).toBe(false);
});

it.each<[string, CommentSceneProposal]>([
  [
    "file",
    {
      ...restamped,
      projection: {
        ...restamped.projection,
        required_files: [
          { asset_id: "library", file_id: "changed", format: "glb" as const },
        ],
      },
    },
  ],
  [
    "hierarchy",
    {
      ...restamped,
      projection: {
        ...restamped.projection,
        removed_object_ids: ["different-group"],
      },
    },
  ],
  ["expired stamp", { ...restamped, projection: structural.projection }],
  ["missing projection", { ...restamped, projection: null }],
  [
    "operations",
    {
      ...restamped,
      operations: [{ op: "decompose_glb", object_id: "changed-group" }],
    },
  ],
  ["state", { ...restamped, state: "applied" as const }],
  ["membership", { ...restamped, pin_ids: ["old-pin"] }],
  ["duplicate identity", { ...second }],
  ["duplicate membership", { ...restamped, pin_ids: ["old-pin", "other-pin"] }],
])(
  "rejects changed or invalid %s even while discovery is reordered",
  (_label, changed) => {
    expect(
      sameCommentAfterDiscovery(
        "project",
        baseline,
        { ...successor, proposals: [second, changed] },
        undefined,
        undefined,
      ),
    ).toBe(false);
  },
);
