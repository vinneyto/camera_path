import type {
  CommentSceneProposal,
  CompiledTrajectory,
  SceneObject,
} from "@camera-path/types/api";
import { expect, it } from "vitest";
import { composeCommentSceneDiffs } from "./compose-comment-scene-diffs";

const before: CompiledTrajectory = {
  project_id: "project",
  revision: 3,
  position_segments: [],
  arc_length_table: [],
  total_length: 0,
  duration_seconds: 0,
  camera_track: {
    default_aim: { kind: "follow_path" },
    keyframes: [],
    default_orientation: {},
    orientation_keyframes: [],
    depth_of_field_keyframes: [],
    world_up: [0, 1, 0],
  },
  motion_profile: { default_speed: 1, keyframes: [] },
};
const id = "5767d722-605e-4e56-a29e-3b842b2c4ae4";
const after: CompiledTrajectory = {
  ...before,
  position_segments: [
    {
      source_segment_id: id,
      p0: [0, 0, 0],
      p1: [1, 0, 0],
      p2: [2, 0, 0],
      p3: [3, 0, 0],
      length: 3,
    },
  ],
  total_length: 3,
  duration_seconds: 3,
};
const job = {
  job_id: "job",
  name: null,
  definition: { project_id: "project", passes: [] },
};
const camera: CommentSceneProposal = {
  pin_id: "a",
  proposal_id: "a",
  pin_ids: ["a"],
  revision: 1,
  receipt: null,
  state: "draft",
  operations: [
    {
      op: "set_trajectory",
      segments: [{ id, kind: "spline", anchor_ids: ["a", "b"] }],
    },
    {
      op: "set_pipeline_draft",
      mode: "create",
      job_id: job.job_id,
      definition: job.definition,
    },
  ],
  camera_projection: {
    scene_revision: 3,
    trajectory: { before, after },
    pipeline: { before: null, after: job },
  },
};
const peer: SceneObject = {
  id,
  project_id: "project",
  name: "Saved",
  sort_order: 0,
  primitive: '{"type":"cube"}',
  format: null,
  parent_id: null,
  library_asset_id: null,
  library_asset_file_id: null,
  visible: true,
  position: [1, 2, 3],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  download_url: null,
};
const independent: CommentSceneProposal = {
  pin_id: "c",
  proposal_id: "c",
  pin_ids: ["c"],
  revision: 1,
  receipt: null,
  state: "draft",
  operations: [
    {
      op: "update_model",
      object_id: id,
      changes: { name: "Neighbor preview" },
    },
  ],
};

it("keeps independent anchor drafts on both sides, but never leaks the mixed draft's anchor by itself", () => {
  const addAnchor = (label: string) => ({
    op: "create_anchor" as const,
    data: { label, surface_position: [1, 0, 0] as [number, number, number] },
  });
  const peerDraft = {
    ...independent,
    operations: [...independent.operations, addAnchor("Independent")],
  };
  const mixed = {
    ...camera,
    operations: [addAnchor("Mixed"), ...camera.operations],
  };
  const compose = (draft: CommentSceneProposal, beforePinId: string) =>
    composeCommentSceneDiffs("project", [peer], [peerDraft, draft], new Map(), {
      sceneEtag: '"3"',
      beforePinId,
    });
  const beforeCamera = compose(mixed, camera.pin_id);
  expect(beforeCamera.beforeAnchors.map(({ data }) => data.label)).toEqual([
    "Independent",
  ]);
  expect(beforeCamera.afterAnchors.map(({ data }) => data.label)).toEqual([
    "Mixed",
    "Independent",
  ]);
  expect(beforeCamera.beforeTrajectory).toBe(before);
  expect(beforeCamera.beforePipelines.get(camera.pin_id)).toBeNull();
  const beforePeer = compose(mixed, independent.pin_id);
  expect(beforePeer.beforeAnchors.map(({ data }) => data.label)).toEqual([
    "Mixed",
  ]);
  expect(beforePeer.beforeTrajectory).toBe(after);
  expect(beforePeer.beforePipelines.get(camera.pin_id)).toBe(job);
  const staleMixed = compose(
    { ...mixed, camera_projection: null },
    camera.pin_id,
  );
  expect(staleMixed.afterAnchors.map(({ data }) => data.label)).toEqual([
    "Independent",
  ]);
});

it("switches route and pipeline together without reverting a compatible independent edit", () => {
  const result = composeCommentSceneDiffs(
    "project",
    [peer],
    [
      independent,
      camera,
      { ...camera, pin_id: "b", proposal_id: "b", pin_ids: ["b"] },
    ],
    new Map(),
    { sceneEtag: '"3"', beforePinId: "a" },
  );
  expect([...result.status.values()].map(({ state }) => state)).toEqual([
    "included",
    "preview-conflict",
    "included",
  ]);
  expect(result.beforeTrajectory).toBe(before);
  expect(result.afterTrajectory).toBe(after);
  expect(result.beforePipelines.get("a")).toBeNull();
  expect(result.afterPipelines.get("a")).toBe(job);
  expect(result.before[0]?.name).toBe("Neighbor preview");
  expect(result.after[0]?.name).toBe("Neighbor preview");
});

it.each([null, undefined, { ...camera.camera_projection!, scene_revision: 2 }])(
  "rejects all operations in a missing or stale projection (%s)",
  (projection) => {
    const result = composeCommentSceneDiffs(
      "project",
      [peer],
      [
        {
          ...camera,
          camera_projection: projection,
          operations: [...camera.operations, ...independent.operations],
        },
      ],
      new Map(),
      { sceneEtag: '"3"' },
    );
    expect(result.status.get("a")?.state).toBe("canonical-conflict");
    expect(result.afterTrajectory).toBeUndefined();
    expect(result.afterPipelines.size).toBe(0);
    expect(result.after).toEqual([peer]);
  },
);

it("keeps granular edits in the compiled slot and switches exact LiDAR presence", () => {
  const saved = { ...after, lidar_timeline: { lidar_keyframe: { id } } };
  const edited = { ...after, lidar_timeline: { lidar_keyframe: null } };
  const trackProposal: CommentSceneProposal = {
    ...camera,
    operations: [{ op: "remove_timeline", timeline: { kind: "lidar", id } }],
    camera_projection: {
      scene_revision: 3,
      trajectory: { before: saved, after: edited },
      pipeline: null,
    },
  };
  const result = composeCommentSceneDiffs(
    "project",
    [peer],
    [
      trackProposal,
      { ...camera, pin_id: "b", proposal_id: "b", pin_ids: ["b"] },
      independent,
    ],
    new Map(),
    { sceneEtag: '"3"', beforePinId: "a" },
  );
  expect(result.beforeTrajectory).toBe(saved);
  expect(result.afterTrajectory).toBe(edited);
  expect(result.status.get("b")?.state).toBe("preview-conflict");
  expect(result.before[0]?.name).toBe("Neighbor preview");
  expect(result.after[0]?.name).toBe("Neighbor preview");
});
