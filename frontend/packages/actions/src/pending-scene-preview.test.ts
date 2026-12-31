import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { createEditorStore } from "@camera-path/store";
import type { SceneReviewBase } from "@camera-path/store/editor-store";
import type {
  CommentSceneProposal,
  CompiledTrajectory,
  SceneObject,
} from "@camera-path/types/api";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { createEditorActions } from "./create-editor-actions";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";

const objectId = "202cd23f-b039-44c8-beed-f77bd7faf846";
const proposal = (
  pin_id: string,
  object_id = objectId,
): CommentSceneProposal => ({
  pin_id,
  proposal_id: pin_id,
  pin_ids: [pin_id],
  receipt: null,
  state: "draft",
  revision: 1,
  operations: [
    {
      op: "create_model",
      object_id,
      data: { name: pin_id, primitive: { type: "cube" } },
    },
  ],
});

it("folds a shared version once, omits it from either peer's Before, and keeps the survivor on Before", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  actions.connectSceneReviewAuthority("p", client);
  const access = actions.getSceneReviewEditor("p")!;
  const base = { etag: '"7"', objects: [] };
  actions.connectSceneReview("p", () => base);
  const first = { kind: "comment", id: "a" } as const;
  const peer = { kind: "comment", id: "b" } as const;
  const unrelated = { kind: "comment", id: "ordinary" } as const;
  const shared = {
    ...proposal(first.id),
    proposal_id: "shared",
    pin_ids: [first.id, peer.id],
  };
  const discover = (proposals: CommentSceneProposal[]) => ({
    scene_revision: 7,
    protected_object_ids: [],
    proposals,
  });
  const preview = () => store.getState().pendingScenePreview!;
  const publish = (discovery: ReturnType<typeof discover>) =>
    actions.providePendingScenePreview(base, discovery, new Map(), access);
  publish(discover([shared, shared]));
  expect(preview().presentation.objects.map(({ id }) => id)).toEqual([
    objectId,
  ]);
  expect(preview().presentation.commentSurfaces?.get(objectId)).toEqual({
    proposalId: "shared",
    revision: 1,
  });
  const initial = preview().presentation;
  expect(actions.readCommentPreviewHit(initial, objectId)).toBeUndefined();
  actions.setActiveTool("comment");
  actions.recordPendingSceneFrame(initial, true, null);
  const hit = actions.readCommentPreviewHit(initial, objectId)!;
  expect(hit.surface.proposalId).toBe("shared");
  // A placement frame must not grant Apply while the comment tool is armed.
  expect(preview().rendered).toBe(false);
  actions.setActiveTool(null);
  expect(actions.isCommentPreviewHitCurrent(hit)).toBe(true);
  expect([...preview().status.keys()]).toEqual([first.id, peer.id]);
  for (const selection of [first, peer]) {
    actions.selectMobilePoint(selection);
    actions.setPendingScenePreviewSide(selection, "before");
    expect(preview().presentation.objects).toEqual([]);
    expect(actions.isCommentPreviewHitCurrent(hit)).toBe(false);
    expect(preview().presentation.commentSurfaces?.has(objectId)).toBe(false);
    expect(
      actions.getPendingReviewedPair(preview().presentation, selection),
    ).toMatchObject({
      pinId: selection.id,
      proposalId: "shared",
      revision: 1,
    });
    actions.setPendingScenePreviewSide(selection, "after");
    expect(preview().presentation.objects).toHaveLength(1);
    expect(actions.isCommentPreviewHitCurrent(hit)).toBe(false);
  }
  actions.selectMobilePoint(unrelated);
  expect(
    actions.getPendingReviewedPair(preview().presentation, unrelated),
  ).toBeNull();
  const placements = preview().presentation.draftPlacements;
  actions.selectMobilePoint(peer);
  actions.setPendingScenePreviewSide(peer, "before");
  const retired = preview().presentation;
  const survivor = discover([
    { ...shared, pin_id: peer.id, pin_ids: [peer.id] },
  ]);
  actions.clearPendingScenePreview({
    refresh: { discovery: survivor, access },
  });
  expect(actions.readCommentPreviewHit(initial, objectId)).toBeUndefined();
  expect(actions.getPendingReviewedPair(retired, peer)).toBeNull();
  publish(survivor);
  expect(store.getState().mobilePointSelection).toBe(peer);
  expect(preview().before).toBe(peer);
  expect(preview().presentation.objects).toEqual([]);
  expect([...preview().status.keys()]).toEqual([peer.id]);
  actions.setPendingScenePreviewSide(peer, "after");
  expect(preview().presentation.draftPlacements).toEqual(placements);
});

function placementReview() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  actions.connectSceneReviewAuthority("p", client);
  const access = actions.getSceneReviewEditor("p")!;
  const ids = [
    objectId,
    "32862930-1ea7-4566-b611-c162675aa161",
    "6d2d6d1f-6aec-42b8-a591-438e11ef152a",
  ];
  const selections = ["a", "b", "c"].map(
    (id) => ({ kind: "comment", id }) as const,
  );
  const assets = new Map();
  const objects = foldCommentSceneDiff(
    "p",
    [],
    ids.flatMap((id, i) => proposal(selections[i].id, id).operations),
    assets,
  );
  let base = { objects, etag: '"7"' };
  actions.connectSceneReview("p", () => base);
  const publish = (revision = 1) =>
    actions.providePendingScenePreview(
      base,
      {
        scene_revision: 7,
        protected_object_ids: [],
        proposals: selections.map(({ id }, i) => ({
          ...proposal(id),
          revision,
          operations: [
            {
              op: "update_model",
              object_id: ids[i],
              changes: { position: [0, i + 1, 0] },
            },
          ],
        })),
      },
      assets,
      access,
    );
  publish();
  return {
    store,
    actions,
    ids,
    selections,
    client,
    publish,
    changeBase: () => {
      base = { objects, etag: '"8"' };
    },
    presentation: () => store.getState().pendingScenePreview!.presentation,
  };
}

it("admits hits only on the drawn live Camera View preview, without granting Apply or a Send hold", () => {
  const { store, actions, ids, selections, presentation, publish } =
    placementReview();
  const after = presentation();
  let rendererCurrent = true;
  const renderer = () => rendererCurrent;
  actions.recordPendingSceneFrame(after, true, null, renderer);
  const orbitHit = actions.readCommentPreviewHit(after, ids[0])!;
  expect(orbitHit).toBeDefined();

  actions.setCameraMode("trajectory");
  actions.setPlaying(true);
  expect(actions.isCommentPreviewHitCurrent(orbitHit)).toBe(false);
  actions.recordPendingSceneFrame(after, false, null, renderer);
  expect(actions.readCommentPreviewHit(after, ids[0])).toBeUndefined();
  actions.recordPendingSceneFrame(after, true, null, renderer);
  const hit = actions.readCommentPreviewHit(after, ids[0])!;
  expect(hit?.surface).toEqual({ proposalId: "a", revision: 1 });
  actions.setPlaying(false);
  expect(actions.isCommentPreviewHitCurrent(hit)).toBe(true);
  actions.setActiveTool("comment", { commentPlacementModifier: "Control" });
  expect(actions.readCommentPreviewHit(after, ids[0])?.surface).toEqual({
    proposalId: "a",
    revision: 1,
  });
  actions.setActiveTool(null);
  expect(actions.isCommentPreviewHitCurrent(hit)).toBe(true);
  expect(store.getState().pendingScenePreview?.rendered).toBe(false);
  expect(actions.captureCommentAfterRefresh()).toBeUndefined();
  expect(actions.beginCommentAfterRefresh("p", 7, {})).toBeUndefined();

  actions.selectMobilePoint(selections[0]);
  expect(actions.getPendingReviewedPair(after, selections[0])).toBeNull();
  actions.recordPendingSceneFrame(after, true, null, renderer);
  rendererCurrent = false;
  expect(actions.readCommentPreviewHit(after, ids[0])).toBeUndefined();
  rendererCurrent = true;
  store.setState({ heldCommentAfter: after });
  actions.recordPendingSceneFrame(after, true, null, renderer);
  expect(actions.readCommentPreviewHit(after, ids[0])).toBeUndefined();
  store.setState({ heldCommentAfter: null });
  publish(2);
  expect(actions.readCommentPreviewHit(after, ids[0])).toBeUndefined();
  expect(actions.readCommentPreviewHit(presentation(), ids[0])).toBeUndefined();
});

it("keeps A's Before frame for the actual B placement draft, without adopting A or C", () => {
  const {
    store,
    actions,
    ids,
    selections: [a, b, c],
    presentation,
  } = placementReview();
  actions.selectDesktopComment(a);
  actions.setPendingScenePreviewSide(a, "before");
  actions.setActiveTool("comment");
  const before = presentation();
  actions.recordSceneReviewFrame(before);
  const hit = actions.readCommentPreviewHit(before, ids[1])!;
  expect(hit.surface).toEqual({ proposalId: b.id, revision: 1 });
  expect(actions.readCommentPreviewHit(before, ids[0])).toBeUndefined();
  expect(
    actions.readCommentPreviewHit(before, ids[2])?.surface.proposalId,
  ).toBe(c.id);
  const draft = {
    kind: "surface" as const,
    hit: {
      position: [0, 2, 0] as [number, number, number],
      normal: null,
      sceneObjectId: null,
      preview: hit,
    },
  };
  actions.selectDesktopComment(draft);
  actions.setActiveTool(null);
  expect(store.getState().desktopCommentDraft).toBe(draft);
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
  expect(actions.isCommentPreviewHitCurrent(hit)).toBe(true);
  expect(presentation()).toBe(before);
  expect(actions.getPendingReviewedPair(before, a)).toBeNull();
  actions.closeDesktopComment(draft);
  expect(actions.isCommentPreviewHitCurrent(hit)).toBe(false);
  expect(presentation().commentSurfaces?.get(ids[0])?.proposalId).toBe(a.id);
});

it.each(["invalidate", "incomplete", "tool", "selection", "renderer"] as const)(
  "retires a captured comment lease on %s and never revives it on the same presentation",
  (reason) => {
    const {
      actions,
      ids,
      selections: [a, b],
      presentation,
    } = placementReview();
    actions.selectDesktopComment(a);
    const same = presentation();
    let usable = true;
    const rendererCurrent = () => usable;
    expect(actions.readCommentPreviewHit(same, ids[1])).toBeUndefined();
    actions.recordSceneReviewFrame(same, true, null, rendererCurrent);
    const old = actions.readCommentPreviewHit(same, ids[1])!;
    expect(actions.isCommentPreviewHitCurrent(old)).toBe(true);
    if (reason === "invalidate") actions.invalidateSceneReviewFrame(same);
    if (reason === "incomplete") actions.recordSceneReviewFrame(same, false);
    if (reason === "tool") {
      actions.setActiveTool("object-transform");
      actions.setActiveTool(null);
    }
    if (reason === "selection") {
      actions.selectDesktopComment(b);
      actions.selectDesktopComment(a);
    }
    if (reason === "renderer") usable = false;
    expect(presentation()).toBe(same);
    expect(actions.isCommentPreviewHitCurrent(old)).toBe(false);
    expect(actions.readCommentPreviewHit(same, ids[1])).toBeUndefined();
    usable = true;
    actions.recordSceneReviewFrame(same, true, null, rendererCurrent);
    const fresh = actions.readCommentPreviewHit(same, ids[1])!;
    expect(actions.isCommentPreviewHitCurrent(fresh)).toBe(true);
    expect(actions.isCommentPreviewHitCurrent(old)).toBe(false);
  },
);

it.each([
  "unchanged",
  "invalidated frame",
  "different renderer",
  "renderer loss",
  "different version",
  "different scene revision",
  "selection round trip",
  "project round trip",
  "session round trip",
] as const)(
  "canonical capture suspends only the selected hit: %s",
  (change) => {
    const {
      store,
      actions,
      ids,
      presentation,
      selections: [a],
      publish,
      client,
      changeBase,
    } = placementReview();
    const before = presentation();
    const isRendererCurrent = () => true;
    let renderer = isRendererCurrent;
    actions.recordSceneReviewFrame(before, true, null, renderer);
    const hit = actions.readCommentPreviewHit(before, ids[1])!;
    const unselected = actions.readCommentPreviewHit(before, ids[1])!;
    const draft = {
      kind: "surface" as const,
      hit: {
        position: [0, 2, 0] as [number, number, number],
        normal: null,
        sceneObjectId: null,
        preview: hit,
      },
    };
    actions.selectDesktopComment(draft, { fromCoordinates: true });
    expect(store.getState().desktopCommentDraft).toBe(draft);
    expect(actions.isCommentPreviewHitCurrent(hit)).toBe(true);
    actions.suspendPendingSceneFrameForCapture(before);
    expect(actions.isCommentPreviewHitCurrent(hit)).toBe(false);
    expect(actions.readCommentPreviewHit(before, ids[1])).toBeUndefined();
    // An unrelated offscreen/canonical frame cannot restore this hit.
    actions.recordSceneReviewFrame({ ...before }, true, null, renderer);
    expect(actions.isCommentPreviewHitCurrent(hit)).toBe(false);

    if (change === "invalidated frame")
      actions.invalidateSceneReviewFrame(before);
    if (change === "different renderer") renderer = () => true;
    if (change === "different version") publish(2);
    if (change === "different scene revision") changeBase();
    if (change === "selection round trip") {
      actions.selectDesktopComment(a);
      actions.setActiveTool("comment");
      actions.selectDesktopComment(draft);
      actions.setActiveTool(null);
    }
    if (change === "session round trip") {
      client.setQueryData(editorSessionQueryKey, {
        user_id: "other",
        username: "other",
      });
      client.setQueryData(editorSessionQueryKey, {
        user_id: "editor",
        username: "editor",
      });
    }
    if (change === "project round trip") {
      actions.connectSceneReviewAuthority("other", client);
      actions.connectSceneReviewAuthority("p", client);
    }
    if (change === "renderer loss") {
      // The production renderer loss listener disconnects this preview scope.
      actions.connectSceneReview("p", () => ({ objects: [], etag: '"7"' }));
    }

    if (change === "unchanged") {
      // Restoring the graph can take more than one draw; no hit is live yet.
      actions.invalidateSceneReviewFrame(before, "initial-asset-load");
      actions.recordSceneReviewFrame(before, false, null, renderer);
      expect(actions.isCommentPreviewHitCurrent(hit)).toBe(false);
    }
    actions.recordSceneReviewFrame(before, true, null, renderer);
    expect(actions.isCommentPreviewHitCurrent(hit)).toBe(
      change === "unchanged",
    );
    expect(actions.isCommentPreviewHitCurrent(unselected)).toBe(false);
  },
);

describe("proposal conflicts before Apply", () => {
  type Operation = CommentSceneProposal["operations"][number];
  type Case = readonly [string, SceneObject, Operation];
  const model = {
    id: objectId,
    project_id: "p",
    name: "saved",
    sort_order: 2,
    parent_id: null,
    library_asset_id: null,
    library_asset_file_id: null,
    format: null,
    download_url: null,
    visible: true,
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    primitive: '{"type":"cube","color":"#60a5fa"}',
  } satisfies SceneObject;
  const point: SceneObject = {
    ...model,
    primitive: null,
    light: {
      type: "point",
      color: "#ffffff",
      intensity: 1,
      cast_shadow: false,
    },
  };
  const group: SceneObject = { ...model, primitive: null, group: true };
  const matrix = [1, 0, 0, 0, 0.25, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const legacyCases = [
    [
      "group rename",
      group,
      { op: "update_model", object_id: objectId, changes: { name: "edit" } },
    ],
    ["group deletion", group, { op: "delete_model", object_id: objectId }],
    ...(["position", "quaternion", "scale"] as const).map(
      (field) =>
        [
          `matrix model ${field} (unchanged value)`,
          { ...model, local_matrix: matrix },
          {
            op: "update_model",
            object_id: objectId,
            changes: { [field]: model[field] },
          },
        ] as const,
    ),
    [
      "matrix point light position",
      { ...point, local_matrix: matrix },
      {
        op: "update_light",
        object_id: objectId,
        changes: { position: [0, 0, 0] },
      },
    ],
  ] satisfies readonly Case[];
  const orderedRemovals = [
    ["model", model, { op: "delete_model", object_id: objectId }],
    ["light", point, { op: "delete_light", object_id: objectId }],
    [
      "skybox",
      {
        ...model,
        primitive: null,
        skybox: true,
        library_asset_id: "panorama",
        library_asset_file_id: "png",
        format: "png",
        download_url: "/panorama.png",
      },
      { op: "set_skybox", object_id: objectId, asset: null },
    ],
    ["group", group, { op: "ungroup_objects", object_id: objectId }],
  ] satisfies readonly Case[];

  it.each([
    ...legacyCases.map(([name, saved, op]) => ({
      name,
      saved,
      op,
      projected: false,
    })),
    ...orderedRemovals.map(([kind, saved, op]) => ({
      name: `linked ${kind} removed and recreated by a still-ready projection`,
      saved,
      op,
      projected: true,
    })),
  ])(
    "excludes $name from the standalone review, After and Apply",
    async ({ saved, op, projected }) => {
      const store = createEditorStore();
      const actions = createEditorActions(store);
      const client = new QueryClient();
      client.setQueryData(editorSessionQueryKey, {
        user_id: "editor",
        username: "editor",
      });
      const authority = actions.connectSceneReviewAuthority("p", client);
      const neighbor = { ...model, id: "neighbor", sort_order: 0 };
      const prefix = { ...model, id: "prefix", sort_order: 1 };
      const emptyGroup = { ...group, id: "empty-group", sort_order: 3 };
      let base: SceneReviewBase = {
        objects:
          projected && op.op !== "ungroup_objects"
            ? [neighbor, prefix, saved, emptyGroup]
            : [neighbor, prefix, saved],
        etag: '"7"',
      };
      const viewport = actions.connectSceneReview("p", () => base);
      const access = actions.getSceneReviewEditor("p")!;
      const preview = () => store.getState().pendingScenePreview!;
      const candidate: CommentSceneProposal = {
        ...proposal("a"),
        operations: [
          {
            op: "update_model",
            object_id: prefix.id,
            changes: { name: "must not leak" },
          },
          op,
          ...(projected
            ? [
                ...(op.op === "ungroup_objects"
                  ? []
                  : [
                      {
                        op: "ungroup_objects" as const,
                        object_id: emptyGroup.id,
                      },
                    ]),
                ...proposal("a", saved.id).operations,
              ]
            : []),
        ],
      };
      const sibling: CommentSceneProposal = {
        ...proposal("b"),
        operations: [
          {
            op: "update_model",
            object_id: neighbor.id,
            changes: { name: "independent" },
          },
        ],
      };
      const selection = { kind: "comment", id: candidate.pin_id } as const;
      const assets = new Map();
      const publish = (revision: number, protectedIds: string[]) => {
        const projection = projected
          ? {
              scene_revision: revision,
              required_files: [],
              upserts: [
                { ...prefix, name: "must not leak" },
                { ...model, name: "a" },
              ],
              removed_object_ids:
                op.op === "ungroup_objects" ? [] : [emptyGroup.id],
            }
          : undefined;
        expect(
          actions.providePendingScenePreview(
            base,
            {
              scene_revision: revision,
              proposals: [{ ...candidate, projection }, sibling],
              protected_object_ids: protectedIds,
            },
            assets,
            access,
          ),
        ).toBe(true);
        return projection;
      };
      try {
        actions.selectMobilePoint(selection);
        const protectedIds = projected ? [saved.id] : [];
        const revision = projected ? 8 : 7;
        if (projected) {
          // Simulate older/stale readiness: the projection advances to the new
          // scene ETag but reports the same net changes after a comment links the ID.
          publish(7, []);
          const unlinked = preview().presentation;
          expect(
            actions.getPendingReviewedPair(unlinked, selection),
          ).toMatchObject({ structural: true, etag: '"7"' });
          base = { ...base, etag: '"8"' };
          viewport.checkCanonical();
          expect(
            actions.getPendingReviewedPair(unlinked, selection),
          ).toBeNull();
        }
        const projection = publish(revision, protectedIds);
        const reason = projected
          ? /linked to a comment/
          : /scene group|matrix-backed/;
        expect
          .soft(() =>
            foldCommentSceneDiff(
              "p",
              base.objects,
              candidate.operations,
              assets,
              new Set(protectedIds),
              undefined,
              { projection, sceneEtag: base.etag },
            ),
          )
          .toThrow(reason);
        const after = preview().presentation;
        expect.soft(preview().status.get("a")).toMatchObject({
          state: "canonical-conflict",
          reason: expect.stringMatching(reason),
        });
        expect.soft(preview().status.get("b")?.state).toBe("included");
        expect
          .soft(after.objects)
          .toEqual([
            { ...neighbor, name: "independent" },
            ...base.objects.slice(1),
          ]);
        expect
          .soft(actions.getPendingReviewedPair(after, selection))
          .toBeNull();
        const send = vi.fn(async () => ({
          revision: 1,
          reviewed_scene_revision: revision,
          applied_scene_revision: revision + 1,
        }));
        const readback = vi.fn(async () => "applied" as const);
        await actions.dispatchPendingSceneApply(
          after,
          selection,
          send,
          readback,
          access,
        );
        expect.soft(send).not.toHaveBeenCalled();
        expect.soft(readback).not.toHaveBeenCalled();
      } finally {
        viewport.disconnect();
        authority();
        client.clear();
      }
    },
  );
});

it("keeps public rendering and comparison separate from even an available editor authority", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const disconnect = actions.connectSceneReviewAuthority("p", client);
  const editor = actions.getSceneReviewEditor("p")!;
  const base: SceneReviewBase = { objects: [], etag: '"7"' };
  const viewport = actions.connectSceneReview(
    "p",
    () => base,
    undefined,
    undefined,
    true,
  );
  const owner = new AbortController();
  const viewer = {
    projectId: "p",
    signal: owner.signal,
    isCurrent: () => !owner.signal.aborted,
  };
  const selection = { kind: "comment", id: "a" } as const;
  actions.selectMobilePoint(selection);
  expect(
    actions.providePendingScenePreview(
      base,
      {
        scene_revision: 7,
        proposals: [proposal("a")],
        protected_object_ids: [],
      },
      new Map(),
      viewer,
    ),
  ).toBe(true);
  const preview = () => store.getState().pendingScenePreview;
  const after = preview()!.presentation;
  expect(after.objects.map(({ id }) => id)).toEqual([objectId]);
  actions.recordSceneReviewFrame(after, true);
  expect(actions.beginSceneReview("p", "mobile", selection)).toBeNull();
  expect(actions.getPendingReviewedPair(after, selection)).toBeNull();
  const send = vi.fn();
  await actions.dispatchPendingSceneApply(
    after,
    selection,
    send,
    vi.fn(),
    editor,
  );
  expect(send).not.toHaveBeenCalled();
  actions.setPendingScenePreviewSide(selection, "before");
  expect(preview()!.presentation.objects).toEqual([]);
  actions.setPendingScenePreviewSide(selection, "after");
  expect(preview()!.presentation.objects.map(({ id }) => id)).toEqual([
    objectId,
  ]);
  owner.abort();
  viewport.checkCanonical();
  expect(preview()).toBeNull();
  viewport.disconnect();
  disconnect();
});

it.each(["red", "blue"] as const)(
  "compares only the admitted Light writer when %s sorts first",
  async (first) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const client = new QueryClient();
    client.setQueryData(editorSessionQueryKey, {
      user_id: "editor",
      username: "editor",
    });
    const disconnect = actions.connectSceneReviewAuthority("p", client);
    const base: SceneReviewBase = {
      objects: [],
      etag: '"7"',
      appearance: { background: { light: "#d8c8b7", dark: "#39302b" } },
    };
    const viewport = actions.connectSceneReview("p", () => base);
    const access = actions.getSceneReviewEditor("p")!;
    const red = "#ff0000";
    const blue = "#0000ff";
    const winner = first === "red" ? red : blue;
    function mixed(
      pin_id: string,
      light: string,
      id: string,
    ): CommentSceneProposal {
      return {
        ...proposal(pin_id, id),
        operations: [
          ...proposal(pin_id, id).operations,
          { op: "set_viewport_background", changes: { light } },
        ],
      };
    }
    const dark = {
      ...proposal("c"),
      operations: [
        { op: "set_viewport_background", changes: { dark: "#114477" } },
      ],
    } satisfies CommentSceneProposal;
    const vignette = {
      ...proposal("d"),
      operations: [{ op: "set_viewport_vignette", changes: { enabled: true } }],
    } satisfies CommentSceneProposal;
    const select = (id: string) => {
      const selection = { kind: "comment", id } as const;
      actions.selectMobilePoint(selection);
      return selection;
    };
    const preview = () => store.getState().pendingScenePreview!;
    const color = () => preview().presentation.appearance?.background;
    const readback = vi.fn(async () => "applied" as const);
    const send = vi.fn(async () => ({
      revision: 1,
      reviewed_scene_revision: 7,
      applied_scene_revision: 8,
    }));
    try {
      const admitted = select("a");
      expect(
        actions.providePendingScenePreview(
          base,
          {
            scene_revision: 7,
            protected_object_ids: [],
            proposals: [
              mixed(
                "b",
                first === "red" ? blue : red,
                "b30c7871-dab0-480d-ab15-e462a2f9f3c7",
              ),
              vignette,
              mixed("a", winner, objectId),
              dark,
            ],
          },
          new Map(),
          access,
        ),
      ).toBe(true);
      const after = preview().presentation;
      expect.soft(color()).toEqual({ light: winner, dark: "#114477" });
      expect.soft(after.objects.map(({ name }) => name)).toEqual(["a"]);
      expect(after.appearance?.vignette?.enabled).toBe(true);
      actions.setPendingScenePreviewSide(admitted, "before");
      expect.soft(color()).toEqual({ light: "#d8c8b7", dark: "#114477" });
      expect.soft(preview().presentation.objects).toEqual([]);
      expect(preview().presentation.appearance?.vignette?.enabled).toBe(true);
      expect(
        actions.getPendingReviewedPair(preview().presentation, admitted),
      ).toMatchObject({
        appearance: { background: { light: winner, dark: "#39302b" } },
      });
      actions.setPendingScenePreviewSide(admitted, "after");
      expect.soft(color()?.light).toBe(winner);

      const blocked = select("b");
      expect.soft(preview().status.get("b")?.state).toBe("preview-conflict");
      for (const side of ["before", "after"] as const) {
        actions.setPendingScenePreviewSide(blocked, side);
        expect.soft(preview().before).toBeNull();
        expect.soft(color()).toEqual({ light: winner, dark: "#114477" });
        expect
          .soft(actions.getPendingReviewedPair(preview().presentation, blocked))
          .toBeNull();
      }
      await actions.dispatchPendingSceneApply(
        preview().presentation,
        blocked,
        send,
        readback,
        access,
      );
      expect.soft(send).not.toHaveBeenCalled();
      expect.soft(readback).not.toHaveBeenCalled();
      send.mockClear();
      readback.mockClear();

      const independent = select("c");
      actions.setPendingScenePreviewSide(independent, "before");
      expect(color()).toEqual({ light: winner, dark: "#39302b" });
      expect(
        actions.getPendingReviewedPair(preview().presentation, independent),
      ).not.toBeNull();

      const selectedAgain = select("a");
      actions.setPendingScenePreviewSide(selectedAgain, "before");
      const pair = actions.getPendingReviewedPair(
        preview().presentation,
        selectedAgain,
      );
      await actions.dispatchPendingSceneApply(
        preview().presentation,
        selectedAgain,
        send,
        readback,
        access,
      );
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          pinId: "a",
          etag: '"7"',
          revision: 1,
          appearance: { background: { light: winner, dark: "#39302b" } },
          objects: [expect.objectContaining({ id: objectId })],
        }),
      );
      expect(readback).toHaveBeenCalledExactlyOnceWith(
        pair,
        { revision: 1, reviewed_scene_revision: 7, applied_scene_revision: 8 },
        access,
        undefined,
      );
    } finally {
      viewport.disconnect();
      disconnect();
      client.clear();
    }
  },
);

it("keeps proposal presence across preview loss only within the same editor authority", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  const session = (user_id: string) =>
    client.setQueryData(editorSessionQueryKey, { user_id, username: user_id });
  session("editor");
  const disconnect = actions.connectSceneReviewAuthority("p", client);
  try {
    const presence = () => [...store.getState().pendingSceneProposalPins];
    const discovery = {
      scene_revision: 7,
      proposals: [proposal("a")],
      protected_object_ids: [],
    };
    const first = actions.getSceneReviewEditor("p")!;
    actions.recordPendingSceneProposalPins(discovery, first);
    actions.clearPendingScenePreview();
    expect(presence()).toEqual(["a"]);
    session("other");
    expect(presence()).toEqual([]);
    actions.recordPendingSceneProposalPins(discovery, first);
    expect(presence()).toEqual([]);
    actions.recordPendingSceneProposalPins(
      discovery,
      actions.getSceneReviewEditor("p")!,
    );
    expect(presence()).toEqual(["a"]);
    disconnect();
    expect(presence()).toEqual([]);
  } finally {
    disconnect();
    client.clear();
  }
});

const emptyRoute = {
  project_id: "p",
  revision: 7,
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
} satisfies CompiledTrajectory;
const drawnRoute: CompiledTrajectory = {
  ...emptyRoute,
  revision: 6,
  position_segments: [
    {
      source_segment_id: "saved",
      p0: [0, 1, 4],
      p1: [1, 1, 4],
      p2: [2, 1, 4],
      p3: [3, 1, 4],
      length: 3,
    },
  ],
  total_length: 3,
  duration_seconds: 3,
};

it.each([
  "takeover",
  "matching route takeover",
  "empty route takeover",
  "no route takeover",
  "editor switch",
  "project switch",
  "asset candidate switch",
  "asset lease availability",
  "asset editor switch",
  "asset renderer switch",
])(
  "binds the display bridge to the verified read and current generation: %s",
  async (ending) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const client = new QueryClient();
    const session = (user_id: string) =>
      client.setQueryData(editorSessionQueryKey, {
        user_id,
        username: user_id,
      });
    session("editor");
    const authority = actions.connectSceneReviewAuthority("p", client);
    let base: SceneReviewBase = { objects: [], etag: '"7"' };
    const assetRead = Promise.withResolvers<void>();
    const refreshAssets = vi.fn<
      (signal: AbortSignal, current: () => boolean) => Promise<void>
    >(() => assetRead.promise);
    const viewport = actions.connectSceneReview(
      "p",
      () => base,
      undefined,
      refreshAssets,
    );
    const access = actions.getSceneReviewEditor("p")!;
    const selection = { kind: "comment", id: "a" } as const;
    const first = proposal("a");
    const otherId = "b30c7871-dab0-480d-ab15-e462a2f9f3c7";
    const other = proposal("b", otherId);
    function publish(proposals: CommentSceneProposal[]) {
      expect(
        actions.providePendingScenePreview(
          base,
          {
            scene_revision: Number(base.etag.slice(1, -1)),
            proposals,
            protected_object_ids: [],
          },
          new Map(),
          access,
        ),
      ).toBe(true);
      return store.getState().pendingScenePreview!.presentation;
    }
    const handoff = () => store.getState().sceneApplyHandoff;
    actions.selectMobilePoint(selection);
    const visible = publish([first, other]);
    const displayed =
      ending === "no route takeover"
        ? null
        : ending === "empty route takeover"
          ? emptyRoute
          : ending === "matching route takeover"
            ? { ...drawnRoute, revision: 7 }
            : drawnRoute;
    actions.recordSceneReviewFrame(visible, true, drawnRoute);
    actions.recordSceneReviewFrame(visible, true, displayed);
    // A draw for a retired presentation cannot replace the last drawn input.
    actions.recordSceneReviewFrame({ ...visible }, true, drawnRoute);
    const pair = actions.getPendingReviewedPair(visible, selection)!;
    const get = Promise.withResolvers<void>();
    const readStarted = Promise.withResolvers<void>();
    const send = vi.fn(async () => ({
      revision: 1,
      reviewed_scene_revision: 7,
      applied_scene_revision: 8,
    }));
    const dispatch = actions.dispatchPendingSceneApply(
      visible,
      selection,
      send,
      async (_pair, _ack, _editor, verify) => {
        readStarted.resolve();
        await get.promise;
        verify?.(base);
        return "applied";
      },
      access,
    );
    await readStarted.promise;
    expect(actions.getPendingReviewedPair(visible, selection)).toBeNull();
    expect(handoff()?.held).toBe(visible);
    expect(handoff()?.heldTrajectory).toBe(displayed);
    const mesh = {
      ...pair.objects[0]!,
      id: "mesh",
      format: "glb" as const,
      primitive: null,
      library_asset_id: "asset",
      library_asset_file_id: "file",
      download_url: ending === "asset lease availability" ? null : "/mesh.glb",
    };
    const saved = [...pair.objects, mesh];
    base = { objects: saved, etag: '"8"' };
    viewport.checkCanonical();
    const unverified = publish([other]);
    actions.completeSceneApplyHandoff(unverified);
    expect(handoff()?.successor).toBeUndefined();
    if (ending === "editor switch") {
      session("another");
      session("editor");
    } else if (ending === "project switch") {
      viewport.disconnect();
      const next = actions.connectSceneReview("other", () => ({
        etag: '"8"',
        objects: [],
      }));
      next.disconnect();
    }
    get.resolve();
    await dispatch;
    expect(send).toHaveBeenCalledOnce();
    if (ending.endsWith("takeover")) {
      expect(handoff()?.successor).toBe(unverified);
      // The exact earlier candidate's renderer receipt cannot release a newer candidate.
      base = { objects: saved, etag: '"9"' };
      viewport.checkCanonical();
      const current = publish([other]);
      actions.completeSceneApplyHandoff(unverified);
      expect(handoff()?.successor).toBe(current);
      expect(handoff()?.heldTrajectory).toBe(displayed);
      actions.completeSceneApplyHandoff(current);
      const create = other.operations[0];
      if (create?.op !== "create_model")
        throw new Error("Expected the fixture model");
      expect(current.objects.map(({ id }) => id)).toEqual([
        objectId,
        "mesh",
        create.object_id,
      ]);
    } else if (ending.startsWith("asset ")) {
      expect(handoff()?.successor).toBe(unverified);
      actions.failSceneApplyAsset(unverified, mesh);
      actions.failSceneApplyAsset(unverified, mesh);
      expect(refreshAssets).toHaveBeenCalledOnce();
      const [signal, ownsCandidate] = refreshAssets.mock.calls[0]!;
      expect(ownsCandidate()).toBe(true);
      expect(handoff()?.assetRecovery).toBe("refreshing");
      const retired = handoff()!;
      if (ending === "asset candidate switch") {
        publish([{ ...other, revision: 2 }]);
      } else if (ending === "asset lease availability") {
        // The authoritative object hasn't changed, but ordinary review still
        // has to retire its old availability snapshot before recomposing.
        const renewed = { ...mesh, download_url: "/mesh.glb" };
        base = {
          ...base,
          objects: [...pair.objects, renewed],
        };
        viewport.checkCanonical();
        expect(store.getState().pendingScenePreview).toBeNull();
        expect(handoff()?.successor).toBeUndefined();
        const exact = base;
        for (const badBase of [
          { ...exact, etag: '"7"' },
          {
            ...exact,
            objects: [
              ...pair.objects,
              { ...renewed, library_asset_file_id: "different" },
            ],
          },
        ]) {
          base = badBase;
          const invalid = publish([other]);
          expect(handoff()?.successor).toBeUndefined();
          actions.completeSceneApplyHandoff(invalid);
          expect(handoff()?.held).toBe(visible);
        }
        base = exact;
        publish([other]);
      } else if (ending === "asset editor switch") {
        session("another");
        session("editor");
      } else {
        viewport.disconnect();
        actions.connectSceneReview("p", () => base).disconnect();
      }
      expect(signal.aborted).toBe(true);
      expect(ownsCandidate()).toBe(false);
      assetRead.resolve();
      await assetRead.promise;
      await actions.retrySceneApplyAssets(retired);
      expect(refreshAssets).toHaveBeenCalledOnce();
      expect(handoff()?.assetRetry).toBeUndefined();
      if (
        ending === "asset candidate switch" ||
        ending === "asset lease availability"
      ) {
        const current = handoff()!.successor!;
        expect(current).toBe(
          store.getState().pendingScenePreview!.presentation,
        );
        expect(current).not.toBe(unverified);
        expect(handoff()?.assetRecovery).toBe("retry");
        expect(actions.failSceneApplyAsset(unverified, mesh)).toBe(false);
        actions.completeSceneApplyHandoff(unverified);
        expect(handoff()?.successor).toBe(current);
        actions.completeSceneApplyHandoff(current);
      }
    }
    expect(handoff()).toBeNull();
    viewport.disconnect();
    authority();
  },
);

it("keeps Before for the same selected thread across a scene read gap without reviving its frame", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const authority = actions.connectSceneReviewAuthority("p", client);
  const objects: SceneReviewBase["objects"] = [];
  let base = { objects, etag: '"7"' };
  const viewport = actions.connectSceneReview("p", () => base);
  const selection = { kind: "comment", id: "a" } as const;
  const draft = proposal("a");
  const publish = (revision: number) => {
    base = { objects, etag: `"${revision}"` };
    expect(
      actions.providePendingScenePreview(
        base,
        {
          scene_revision: revision,
          proposals: [draft],
          protected_object_ids: [],
        },
        new Map(),
        actions.getSceneReviewEditor("p")!,
      ),
    ).toBe(true);
  };
  const preview = () => store.getState().pendingScenePreview!;
  try {
    actions.selectMobilePoint(selection);
    publish(7);
    actions.setPendingScenePreviewSide(selection, "before");
    const retired = preview().presentation;
    actions.clearPendingScenePreview();
    expect(preview()).toBeNull();
    publish(8);
    expect(preview().before).toBe(selection);
    expect(preview().presentation).not.toBe(retired);
    expect(actions.getPendingReviewedPair(retired, selection)).toBeNull();

    // Closing and reopening during another read gap is a new selection intent.
    actions.clearPendingScenePreview();
    actions.closeMobilePoint(selection);
    const reopened = { ...selection };
    actions.selectMobilePoint(reopened);
    publish(9);
    expect(preview().before).toBeNull();
    actions.setPendingScenePreviewSide(reopened, "before");
    expect(preview().before).toBe(reopened);
    client.setQueryData(editorSessionQueryKey, {
      user_id: "next-editor",
      username: "next-editor",
    });
    publish(9);
    expect(preview().before).toBeNull();
  } finally {
    viewport.disconnect();
    authority();
    client.clear();
  }
});

it("composes before selection, compares just the selected proposal, and rejects retired frames", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const authority = actions.connectSceneReviewAuthority("p", client);
  const base = { objects: [], etag: '"7"' };
  const viewport = actions.connectSceneReview("p", () => base);
  const access = actions.getSceneReviewEditor("p")!;
  const drafts = [
    proposal("a"),
    proposal("conflict"),
    proposal("b", "b30c7871-dab0-480d-ab15-e462a2f9f3c7"),
  ];
  expect(
    actions.providePendingScenePreview(
      base,
      { scene_revision: 6, proposals: drafts, protected_object_ids: [] },
      new Map(),
      access,
    ),
  ).toBe(false);
  expect(store.getState().pendingScenePreview).toBeNull();
  expect(
    actions.providePendingScenePreview(
      base,
      { scene_revision: 7, proposals: drafts, protected_object_ids: [] },
      new Map(),
      access,
    ),
  ).toBe(true);
  const preview = () => store.getState().pendingScenePreview!;
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual([
    "a",
    "b",
  ]);
  expect(preview().status.get("conflict")?.state).toBe("preview-conflict");
  expect(store.getState().sceneReview).toBeNull();
  expect(store.getState().sceneWriteEpoch).toBe(0);
  const selection = { kind: "comment", id: "a" } as const;
  actions.selectMobilePoint(selection);
  const after = preview().presentation;
  actions.setPendingScenePreviewSide(selection, "before");
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual(["b"]);
  actions.recordSceneReviewFrame(after, true);
  expect(preview().rendered).toBe(false);
  actions.closeMobilePoint(selection);
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual([
    "a",
    "b",
  ]);
  const compatible = drafts.filter(({ pin_id }) => pin_id !== "conflict");
  const publish = (proposals: CommentSceneProposal[]) =>
    actions.providePendingScenePreview(
      base,
      { scene_revision: 7, proposals, protected_object_ids: [] },
      new Map(),
      access,
    );
  publish(compatible);
  actions.selectMobilePoint(selection);
  actions.recordSceneReviewFrame(preview().presentation, true);
  const pair = actions.getPendingReviewedPair(
    preview().presentation,
    selection,
  )!;
  expect(pair.objects.map(({ name }) => name)).toEqual(["a"]);
  const response = Promise.withResolvers<never>();
  const send = vi.fn(() => response.promise);
  const recover = vi.fn();
  const presentationAtDispatch = preview().presentation;
  const dispatch = actions.dispatchPendingSceneApply(
    preview().presentation,
    selection,
    send,
    recover,
    access,
  );
  // Discovery can retire the whole presentation while an already-dispatched
  // POST is in flight. A 409 must still fence this exact pair on republish.
  expect(send).toHaveBeenCalledOnce();
  actions.clearPendingScenePreview();
  expect(store.getState().pendingScenePreview).toBeNull();
  expect(store.getState().sceneApplyHandoff?.held).toBe(presentationAtDispatch);
  response.reject(new ApiError("Rejected by the server", 409));
  await dispatch;
  expect(store.getState().sceneApplyHandoff).toBeNull();
  publish(compatible);
  expect(preview().status.get("a")).toMatchObject({
    state: "canonical-conflict",
    reason: expect.stringMatching(/^Rejected by the server/),
  });
  expect(store.getState().sceneReviewNotice).toMatchObject({
    kind: "rejected",
    conflict: true,
    pinId: "a",
    pair: { etag: '"7"', revision: 1 },
  });
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual(["b"]);
  publish(
    compatible.map((draft) =>
      draft.pin_id === "a" ? { ...draft, revision: 2 } : draft,
    ),
  );
  expect(preview().status.get("a")).toMatchObject({
    state: "included",
    revision: 2,
  });
  expect(store.getState().sceneReviewNotice).toBeNull();
  actions.recordSceneReviewFrame(preview().presentation, true);
  expect(
    actions.getPendingReviewedPair(preview().presentation, selection)?.revision,
  ).toBe(2);
  expect(send).toHaveBeenCalledOnce();
  expect(recover).not.toHaveBeenCalled();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "another",
    username: "another",
  });
  expect(store.getState().pendingScenePreview).toBeNull();
  expect(
    actions.providePendingScenePreview(
      base,
      { scene_revision: 7, proposals: drafts, protected_object_ids: [] },
      new Map(),
      access,
    ),
  ).toBe(false);
  viewport.disconnect();
  authority();
});

it("applies only the exact current Before proposal without acknowledging any After frame", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const disconnect = actions.connectSceneReviewAuthority("p", client);
  let base = { objects: [], etag: '"7"' };
  const viewport = actions.connectSceneReview("p", () => base);
  try {
    const access = actions.getSceneReviewEditor("p")!;
    const selection = { kind: "comment", id: "a" } as const;
    const other = { kind: "comment", id: "b" } as const;
    const drafts = [
      proposal(selection.id),
      proposal(other.id, "b30c7871-dab0-480d-ab15-e462a2f9f3c7"),
    ];
    const publish = () =>
      actions.providePendingScenePreview(
        base,
        { scene_revision: 7, proposals: drafts, protected_object_ids: [] },
        new Map(),
        access,
      );
    const preview = () => store.getState().pendingScenePreview!;
    actions.selectMobilePoint(selection);
    expect(publish()).toBe(true);
    actions.setPendingScenePreviewSide(selection, "before");
    const retired = preview().presentation;
    expect(publish()).toBe(true);
    const { presentation, before, rendered } = preview();
    expect(before).toBe(selection);
    expect(rendered).toBe(false);
    expect(presentation.objects.map(({ name }) => name)).toEqual(["b"]);
    expect(actions.getPendingReviewedPair(retired, selection)).toBeNull();
    expect(actions.getPendingReviewedPair(presentation, other)).toBeNull();
    expect(
      actions.getPendingReviewedPair(presentation, { ...selection }),
    ).toBeNull();
    const pair = actions.getPendingReviewedPair(presentation, selection);
    expect(pair).toMatchObject({ pinId: "a", etag: '"7"', revision: 1 });
    expect(pair?.objects.map(({ name }) => name)).toEqual(["a"]);

    const response = Promise.withResolvers<never>();
    const send = vi.fn(() => response.promise);
    const refresh = vi.fn();
    const dispatch = (stamp = presentation, target = selection) =>
      actions.dispatchPendingSceneApply(stamp, target, send, refresh, access);
    await dispatch(retired);
    await dispatch(presentation, { ...selection });
    let mayDispatch = true;
    const startCapture = store.subscribe((state) => {
      if (state.sceneReviewNotice?.kind === "pending") mayDispatch = false;
    });
    const guardedSend = vi.fn(async () => {
      throw new ApiError("Unexpected Apply", 503);
    });
    // The pending notice synchronously notifies subscribers before the POST.
    await actions.dispatchPendingSceneApply(
      presentation,
      selection,
      guardedSend,
      refresh,
      access,
      () => mayDispatch,
    );
    startCapture();
    expect(mayDispatch).toBe(false);
    expect(guardedSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(store.getState().sceneReviewNotice).toBeNull();
    // Ordinary Before Apply still works without a drawn frame or capture guard.
    const pending = dispatch();
    await dispatch();
    expect(send).toHaveBeenCalledExactlyOnceWith(pair);
    expect(preview().before).toBe(selection);
    expect(preview().presentation).toBe(presentation);
    expect(preview().rendered).toBe(false);
    expect(store.getState().sceneApplyHandoff).toBeNull();
    response.reject(new ApiError("Rejected by the server", 409));
    await pending;
    expect(refresh).not.toHaveBeenCalled();
    expect(actions.getPendingReviewedPair(presentation, selection)).toBeNull();
    expect(
      actions.getPendingReviewedPair(preview().presentation, selection),
    ).toBeNull();

    actions.selectMobilePoint(other);
    base = { ...base, etag: '"8"' };
    expect(
      actions.getPendingReviewedPair(preview().presentation, other),
    ).toBeNull();
    client.setQueryData(editorSessionQueryKey, {
      user_id: "different-editor",
      username: "different-editor",
    });
    await dispatch();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    viewport.disconnect();
    disconnect();
  }
});
