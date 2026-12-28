import type {
  CommentSceneProposal,
  ProjectedCompiledTrajectory,
  ProjectedPipelineDraft,
  SceneObject,
  ViewportAppearance,
} from "@camera-path/types/api";
import { collectProposedAnchors } from "./collect-proposed-anchors";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import {
  indexCommentSceneProposals,
  type DiscoveredSceneProposal,
} from "./index-comment-scene-proposals";
import { foldViewportAppearance } from "./fold-viewport-appearance";
import { isTimelineProposalOperation } from "./is-timeline-proposal-operation";
import { mergeProjectedPreview } from "./merge-projected-preview";
import { sceneDiffImpact, type SceneDiffImpact } from "./scene-diff-impact";
import type { ScenePreviewAsset } from "./scene-preview-types";
import type {
  CommentSceneProposalStatus,
  ProposedSceneAnchor,
} from "@camera-path/store/editor-store";
import type { CommentPreviewSurface } from "@camera-path/types/editor-state";
import { updateCommentPreviewSurfaces } from "./update-comment-preview-surfaces";

export type CommentSceneComposition = {
  after: readonly SceneObject[];
  before: readonly SceneObject[];
  beforeTrajectory?: ProjectedCompiledTrajectory;
  afterTrajectory?: ProjectedCompiledTrajectory;
  beforeAppearance?: ViewportAppearance;
  afterAppearance?: ViewportAppearance;
  beforePipelines: ReadonlyMap<string, ProjectedPipelineDraft | null>;
  afterPipelines: ReadonlyMap<string, ProjectedPipelineDraft | null>;
  afterRecreatedIds: ReadonlySet<string>;
  beforeRecreatedIds: ReadonlySet<string>;
  afterPlacements: ReadonlyMap<string, string>;
  beforePlacements: ReadonlyMap<string, string>;
  afterCommentSurfaces: ReadonlyMap<string, CommentPreviewSurface>;
  beforeCommentSurfaces: ReadonlyMap<string, CommentPreviewSurface>;
  afterAnchors: readonly ProposedSceneAnchor[];
  beforeAnchors: readonly ProposedSceneAnchor[];
  status: ReadonlyMap<string, CommentSceneProposalStatus>;
  standalone: ReadonlyMap<string, Standalone>;
};

type Operation = CommentSceneProposal["operations"][number];
type AppearanceSlot = "light" | "dark" | "vignette";
type Identities = Map<string, symbol>;
type Target = { object?: symbol; parent?: symbol };
type Projected = { objects: readonly SceneObject[]; ids: Identities };
type Standalone = {
  objects: readonly SceneObject[];
  recreatedIds: ReadonlySet<string>;
};

/**
 * Compose from the saved scene. Each draft must be valid on its own (Apply
 * does not include other drafts) and compatible with the accumulated preview.
 */
export function composeCommentSceneDiffs(
  projectId: string,
  canonical: readonly SceneObject[],
  proposals: readonly DiscoveredSceneProposal[],
  assets: ReadonlyMap<string, ScenePreviewAsset>,
  {
    beforePinId,
    pinLinks,
    sceneEtag,
    appearance,
  }: {
    beforePinId?: string;
    pinLinks?: ReadonlySet<string>;
    sceneEtag?: string;
    appearance?: ViewportAppearance;
  } = {},
): CommentSceneComposition {
  const index = indexCommentSceneProposals(projectId, proposals);
  const pending = index.entries.filter(
    ({ proposal }) => proposal.state === "draft" && proposal.receipt === null,
  );
  const status = new Map<string, CommentSceneProposalStatus>();
  const standaloneByProposal = new Map<string, Standalone>();
  const canonicalById = new Map(canonical.map((object) => [object.id, object]));
  const originalIds = new Map(canonical.map(({ id }) => [id, Symbol()]));
  const canonicalGraph = { objects: canonical, ids: originalIds };
  const origins = new Map<symbol, string>();
  const afterCommentSurfaces = new Map<string, CommentPreviewSurface>();
  const accepted: {
    key: string;
    proposal: DiscoveredSceneProposal;
    trace: Target[];
    births: symbol[];
    impacts: SceneDiffImpact[];
    standalone: Projected;
    commentSurface?: CommentPreviewSurface;
    projected?: Projected;
  }[] = [];
  const measureImpact = pending.some(
    ({ proposal }) => proposal.projection != null,
  );
  let after = canonical;
  let afterIds = originalIds;
  let afterTrajectory: ProjectedCompiledTrajectory | undefined;
  let afterAppearance = appearance;
  const afterPipelines = new Map<string, ProjectedPipelineDraft | null>();
  const pipelineIds = new Set<string>();
  const ownedAppearance = new Set<AppearanceSlot>();

  function tryFold(
    scene: readonly SceneObject[],
    operations: readonly Operation[],
    visit?: Parameters<typeof foldCommentSceneDiff>[5],
  ) {
    try {
      return foldCommentSceneDiff(
        projectId,
        scene,
        operations,
        assets,
        pinLinks,
        visit,
      );
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  function target(
    ids: Identities,
    op: Operation,
    object?: SceneObject,
  ): Target {
    let parent: string | null | undefined;
    if (op.op === "create_model") parent = op.data.parent_id;
    if (op.op === "update_model") {
      const { parent_id, position, quaternion, scale } = op.changes;
      // Local transform fields address the existing parent frame unless the
      // operation explicitly sets a new parent (including detaching to root).
      parent =
        parent_id !== undefined
          ? parent_id
          : position || quaternion || scale
            ? object?.parent_id
            : undefined;
    }
    return {
      // Panorama operations address a singleton slot. The fold still checks
      // placement ID and validates every operation's type/field constraints.
      object:
        "object_id" in op && op.op !== "set_skybox"
          ? ids.get(op.object_id)
          : undefined,
      parent: parent ? ids.get(parent) : undefined,
    };
  }

  function advance(ids: Identities, op: Operation, birth: symbol) {
    if (
      op.op === "create_model" ||
      op.op === "create_light" ||
      op.op === "group_objects"
    ) {
      if (ids.has(op.object_id))
        throw new Error("The proposed scene object ID is already occupied.");
      ids.set(op.object_id, birth);
    }
    if (
      op.op === "delete_model" ||
      op.op === "delete_light" ||
      op.op === "ungroup_objects"
    )
      ids.delete(op.object_id);
    if (op.op === "set_skybox") {
      if (!op.asset) ids.delete(op.object_id);
      else if (!ids.has(op.object_id)) ids.set(op.object_id, birth);
    }
  }

  function projectedFold(
    proposal: DiscoveredSceneProposal,
    key: string,
    ids: Identities,
    births: symbol[],
  ) {
    const { operations, projection, revision } = proposal;
    if (projection === null)
      return "This proposal no longer matches the saved scene or files.";
    try {
      operations.forEach((op, index) => advance(ids, op, births[index]!));
      for (const id of projection?.removed_object_ids ?? []) ids.delete(id);
      for (const { id } of projection?.upserts ?? []) {
        if (ids.has(id)) continue;
        const birth = Symbol();
        ids.set(id, birth);
        origins.set(birth, JSON.stringify([key, revision, id]));
      }
      return foldCommentSceneDiff(
        projectId,
        canonical,
        operations,
        assets,
        pinLinks,
        undefined,
        {
          projection,
          sceneEtag,
          recreatedIds: recreated(ids),
        },
      );
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  function mergeProjection(
    scene: readonly SceneObject[],
    ids: Identities,
    projected: Projected,
  ) {
    try {
      const merged = mergeProjectedPreview(
        scene,
        canonicalById,
        projected.objects,
        ids,
        projected.ids,
        originalIds,
      );
      for (const [id, birth] of originalIds)
        if (projected.ids.get(id) !== birth) ids.delete(id);
      for (const [id, birth] of projected.ids)
        if (originalIds.get(id) !== birth) ids.set(id, birth);
      return merged;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  function overlaps(a: SceneDiffImpact, b: SceneDiffImpact) {
    for (const id of a.writes)
      if (b.writes.has(id) || b.lineage.has(id)) return true;
    for (const id of b.writes) if (a.lineage.has(id)) return true;
    for (const order of a.sortSlots) if (b.sortSlots.has(order)) return true;
    return false;
  }

  function assertSameTarget(expected: Target, observed: Target) {
    if (expected.object !== observed.object)
      throw new Error(
        "The placement ID no longer names the same object in the combined preview.",
      );
    if (expected.parent !== observed.parent)
      throw new Error(
        "The combined preview references a different parent placement.",
      );
  }

  for (const { key, proposal } of pending) {
    const {
      revision,
      operations,
      projection,
      camera_projection: camera,
    } = proposal;
    const timelines = operations.some(isTimelineProposalOperation);
    const trajectory =
      operations.some((op) => op.op === "set_trajectory") || timelines;
    const pipeline = operations.find((op) => op.op === "set_pipeline_draft");
    if (
      camera === null ||
      (camera && sceneEtag !== `"${camera.scene_revision}"`) ||
      trajectory !== !!camera?.trajectory ||
      (timelines &&
        (!camera?.trajectory?.before.lidar_timeline ||
          !camera.trajectory.after.lidar_timeline)) ||
      !!pipeline !== !!camera?.pipeline ||
      (camera?.trajectory &&
        (camera.trajectory.before.project_id !== projectId ||
          camera.trajectory.after.project_id !== projectId)) ||
      (pipeline &&
        (camera?.pipeline?.after.job_id !== pipeline.job_id ||
          camera?.pipeline?.after.definition.project_id !== projectId))
    ) {
      status.set(key, {
        state: "canonical-conflict",
        revision,
        reason:
          "The proposal no longer matches the saved trajectory or pipeline draft.",
      });
      continue;
    }
    if (
      (trajectory && afterTrajectory) ||
      (pipeline && pipelineIds.has(pipeline.job_id))
    ) {
      status.set(key, {
        state: "preview-conflict",
        revision,
        reason:
          "Another proposal already changes this trajectory or pipeline draft.",
      });
      continue;
    }
    const trace: Target[] = [];
    const births = operations.map(() => Symbol());
    operations.forEach((op, index) => {
      if (
        op.op === "create_model" ||
        op.op === "set_skybox" ||
        op.op === "group_objects"
      )
        origins.set(births[index]!, JSON.stringify([key, revision, index]));
    });
    const standaloneIds = new Map(originalIds);
    const standalone =
      projection !== undefined
        ? projectedFold(proposal, key, standaloneIds, births)
        : tryFold(canonical, operations, (op, index, object) => {
            trace[index] = target(standaloneIds, op, object);
            advance(standaloneIds, op, births[index]!);
          });
    if (typeof standalone === "string") {
      status.set(key, {
        state: "canonical-conflict",
        revision,
        reason: standalone,
      });
      continue;
    }
    const appearanceSlots = new Set<AppearanceSlot>();
    for (const op of operations) {
      if (op.op === "set_viewport_background") {
        // Null clears the override; only omission leaves the theme unclaimed.
        if (op.changes.light !== undefined) appearanceSlots.add("light");
        if (op.changes.dark !== undefined) appearanceSlots.add("dark");
      }
      // Partial vignette patches read the other saved parameters, and a reset
      // replaces all of them. Review the effect as one slot.
      if (op.op === "set_viewport_vignette") appearanceSlots.add("vignette");
    }
    if ([...appearanceSlots].some((slot) => ownedAppearance.has(slot))) {
      status.set(key, {
        state: "preview-conflict",
        revision,
        reason:
          "Another proposal already changes this viewport appearance setting.",
      });
      continue;
    }
    const projected = projection
      ? { objects: standalone, ids: standaloneIds }
      : undefined;
    const impacts = measureImpact
      ? [sceneDiffImpact(canonical, standalone, operations)]
      : [];
    const candidates = accepted.filter((entry) => projected || entry.projected);
    const collides = () =>
      impacts.some((mine) =>
        candidates.some(({ impacts }) =>
          impacts.some((other) => overlaps(mine, other)),
        ),
      );
    const combinedIds = after === canonical ? standaloneIds : new Map(afterIds);
    const conflict =
      "This proposal overlaps another preview's placement, lineage, or order.";
    const combined = collides()
      ? conflict
      : after === canonical
        ? standalone
        : projected
          ? mergeProjection(after, combinedIds, projected)
          : tryFold(after, operations, (op, index, object) => {
              assertSameTarget(trace[index]!, target(combinedIds, op, object));
              advance(combinedIds, op, births[index]!);
            });
    // Legacy folds can also reindex rows based on earlier previews. Compare
    // both their standalone and actual composed effects to structural drafts.
    if (
      measureImpact &&
      !projected &&
      typeof combined !== "string" &&
      after !== canonical
    )
      impacts.push(sceneDiffImpact(after, combined, operations));
    if (typeof combined === "string" || collides()) {
      status.set(key, {
        state: "preview-conflict",
        revision,
        reason: typeof combined === "string" ? combined : conflict,
      });
      continue;
    }
    const standaloneGraph = { objects: standalone, ids: standaloneIds };
    const commentSurface = proposal.proposal_id
      ? { proposalId: proposal.proposal_id, revision }
      : undefined;
    updateCommentPreviewSurfaces(
      afterCommentSurfaces,
      canonicalGraph,
      { objects: after, ids: afterIds },
      { objects: combined, ids: combinedIds },
      standaloneGraph,
      commentSurface,
    );
    after = combined;
    afterIds = combinedIds;
    for (const slot of appearanceSlots) ownedAppearance.add(slot);
    afterAppearance = foldViewportAppearance(afterAppearance, operations);
    if (camera?.trajectory) afterTrajectory = camera.trajectory.after;
    if (pipeline && camera?.pipeline) {
      pipelineIds.add(pipeline.job_id);
      afterPipelines.set(key, camera.pipeline.after);
    }
    accepted.push({
      key,
      proposal,
      trace,
      births,
      impacts,
      projected,
      standalone: standaloneGraph,
      commentSurface,
    });
    status.set(key, { state: "included", revision });
    if (projected)
      standaloneByProposal.set(key, {
        objects: standalone,
        recreatedIds: recreated(standaloneIds),
      });
  }

  let before = after;
  let beforeIds = afterIds;
  let beforeTrajectory = afterTrajectory;
  let beforeAppearance = afterAppearance;
  const beforePipelines = new Map(afterPipelines);
  const afterAnchors = accepted.flatMap(({ key, proposal }) =>
    collectProposedAnchors(key, proposal),
  );
  let beforeAnchors = afterAnchors;
  let beforeCommentSurfaces = afterCommentSurfaces;
  const beforeKey =
    beforePinId === undefined ? undefined : index.byPin.get(beforePinId)?.key;
  if (beforeKey !== undefined && status.get(beforeKey)?.state === "included") {
    // Replay only the admitted drafts. A dependent legacy operation can now
    // be impossible; leave it out without dropping its draft's unrelated edits.
    // A structural draft is always replayed or omitted as one delta.
    before = canonical;
    beforeIds = new Map(originalIds);
    beforeAnchors = [];
    beforeAppearance = appearance;
    beforeCommentSurfaces = new Map();
    for (const {
      key,
      proposal,
      trace,
      births,
      projected,
      standalone,
      commentSurface,
    } of accepted) {
      if (key === beforeKey) {
        if (proposal.camera_projection?.trajectory)
          beforeTrajectory = proposal.camera_projection.trajectory.before;
        if (proposal.camera_projection?.pipeline)
          beforePipelines.set(key, proposal.camera_projection.pipeline.before);
        continue;
      }
      const previous = { objects: before, ids: new Map(beforeIds) };
      const updateCommentSurfaces = () =>
        updateCommentPreviewSurfaces(
          beforeCommentSurfaces,
          canonicalGraph,
          previous,
          { objects: before, ids: beforeIds },
          standalone,
          commentSurface,
        );
      if (projected) {
        const remaining = mergeProjection(before, beforeIds, projected);
        if (typeof remaining !== "string") {
          before = remaining;
          beforeAppearance = foldViewportAppearance(
            beforeAppearance,
            proposal.operations,
          );
          beforeAnchors.push(...collectProposedAnchors(key, proposal));
        } else if (proposal.camera_projection) {
          if (proposal.camera_projection.trajectory)
            beforeTrajectory = undefined;
          beforePipelines.delete(key);
        }
        updateCommentSurfaces();
        continue;
      }
      // Camera fields and any placement changes in a camera proposal are one draft.
      // On the counterfactual, omit all its changes if any target no longer matches.
      if (proposal.camera_projection) {
        const ids = new Map(beforeIds);
        const remaining = tryFold(
          before,
          proposal.operations,
          (op, index, object) => {
            assertSameTarget(trace[index]!, target(ids, op, object));
            advance(ids, op, births[index]!);
          },
        );
        if (typeof remaining === "string") {
          if (proposal.camera_projection.trajectory)
            beforeTrajectory = undefined;
          beforePipelines.delete(key);
        } else {
          before = remaining;
          beforeIds = ids;
          beforeAppearance = foldViewportAppearance(
            beforeAppearance,
            proposal.operations,
          );
          beforeAnchors.push(...collectProposedAnchors(key, proposal));
        }
        updateCommentSurfaces();
        continue;
      }
      beforeAnchors.push(...collectProposedAnchors(key, proposal));
      for (const [index, op] of proposal.operations.entries()) {
        const remaining = tryFold(before, [op], (_, __, object) => {
          assertSameTarget(trace[index]!, target(beforeIds, op, object));
        });
        if (typeof remaining === "string") continue;
        before = remaining;
        beforeAppearance = foldViewportAppearance(beforeAppearance, [op]);
        advance(beforeIds, op, births[index]!);
      }
      updateCommentSurfaces();
    }
  }

  function recreated(ids: Identities) {
    return new Set(
      [...originalIds]
        .filter(([id, birth]) => ids.has(id) && ids.get(id) !== birth)
        .map(([id]) => id),
    );
  }

  function placements(ids: Identities) {
    const result = new Map<string, string>();
    for (const [id, birth] of ids) {
      const origin = origins.get(birth);
      if (origin) result.set(id, origin);
    }
    return result;
  }
  function byPin<T>(values: ReadonlyMap<string, T>) {
    const result = new Map<string, T>();
    for (const [pinId, { key }] of index.byPin)
      if (values.has(key)) result.set(pinId, values.get(key)!);
    return result;
  }

  return {
    before,
    after,
    beforeTrajectory,
    afterTrajectory,
    beforeAppearance,
    afterAppearance,
    beforePipelines: byPin(beforePipelines),
    afterPipelines: byPin(afterPipelines),
    beforeRecreatedIds: recreated(beforeIds),
    afterRecreatedIds: recreated(afterIds),
    beforePlacements: placements(beforeIds),
    afterPlacements: placements(afterIds),
    beforeCommentSurfaces,
    afterCommentSurfaces,
    beforeAnchors,
    afterAnchors,
    status: byPin(status),
    standalone: byPin(standaloneByProposal),
  };
}
