"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useEditorActions } from "./actions-provider";
import { useProjectId } from "@camera-path/store";
import type {
  SavedReviewSelection,
  SceneReviewAfter,
  ScenePresentation,
} from "@camera-path/store/editor-store";
import {
  applyCommentSceneDiff,
  getCommentSceneDiff,
  getLibraryAsset,
  getGetJobQueryKey,
  getGetCommentThreadQueryKey,
  getGetPublicCommentThreadQueryKey,
  getListJobsQueryKey,
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { assertReviewPanorama } from "@camera-path/api/resources/assert-review-panorama";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import type { CommentSceneDiff, LibraryAsset } from "@camera-path/types/api";
import { collectProposedAnchors } from "./collect-proposed-anchors";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import { isTimelineProposalOperation } from "./is-timeline-proposal-operation";
import { matchesReviewedScene } from "./matches-reviewed-scene";
import { readReviewedProposalResult } from "./read-reviewed-proposal-result";
import { commentSceneProposalKey } from "./comment-scene-proposal-key";
import { foldViewportAppearance } from "./fold-viewport-appearance";
import { sameViewportAppearance } from "@camera-path/types/same-viewport-appearance";

export function useCommentSceneReview() {
  const client = useQueryClient();
  const projectId = useProjectId();
  const actions = useEditorActions();
  const { canEdit, userId } = useAuth();

  function editorAccess() {
    const access = actions.getSceneReviewEditor(projectId);
    return canEdit && access?.subject === userId ? access : undefined;
  }

  async function getProposal(
    projectId: string,
    pinId: string,
    signal: AbortSignal,
  ) {
    const response = await getCommentSceneDiff(projectId, pinId, { signal });
    if (response.status !== 200)
      throw new Error("Could not load the scene proposal.");
    return response.data;
  }

  async function review(
    layout: "desktop" | "mobile",
    selection: SavedReviewSelection,
  ) {
    const access = editorAccess();
    if (!access) return;
    const permission = access.isCurrent;
    const intent = actions.beginSceneReview(projectId, layout, selection);
    if (!intent) return;
    const { signal } = intent;
    try {
      const proposal = await getProposal(projectId, selection.id, signal);
      if (!permission() || signal.aborted) return;
      if (
        proposal.operations.some(
          (op) =>
            op.op === "set_trajectory" ||
            op.op === "set_pipeline_draft" ||
            isTimelineProposalOperation(op),
        )
      )
        throw new Error(
          "Review this proposal with the Before/After comparison.",
        );
      if (
        proposal.state !== "draft" ||
        proposal.proposal_id === null ||
        !Number.isSafeInteger(proposal.revision) ||
        proposal.revision < 1 ||
        !proposal.operations.length
      ) {
        actions.setSceneReviewNotice(
          intent,
          proposal.state === "applied"
            ? "This scene proposal was already applied."
            : "This comment has no scene proposal to review.",
        );
        return;
      }
      const ids = new Set<string>();
      for (const op of proposal.operations) {
        const asset =
          op.op === "create_model"
            ? op.data.asset
            : op.op === "update_model"
              ? op.changes.asset
              : op.op === "set_skybox"
                ? op.asset
                : null;
        if (asset) ids.add(asset.asset_id);
      }
      const [canonical, entries] = await Promise.all([
        readSceneReviewCanonical(client, projectId, selection.id, {
          permission,
          signal,
        }),
        Promise.all(
          [...ids].map(async (id): Promise<[string, LibraryAsset]> => {
            const response = await getLibraryAsset(id, { signal });
            if (response.status !== 200 || response.data.id !== id)
              throw new Error("The exact Library asset is unavailable.");
            return [id, response.data];
          }),
        ),
      ]);
      if (!permission() || signal.aborted) return;
      if (!canonical.pins.some(({ id }) => id === selection.id))
        throw new Error("This comment is no longer available for review.");
      const assets = new Map(entries);
      for (const op of proposal.operations) {
        if (op.op !== "set_skybox" || !op.asset) continue;
        const asset = assets.get(op.asset.asset_id);
        const file = asset?.files.find(({ id }) => id === op.asset?.file_id);
        if (
          !file?.download_url ||
          file.id !== asset?.primary_file_id ||
          file.format !== "png" ||
          asset.status !== "ready"
        )
          throw new Error(
            "The exact Library panorama is missing or not ready.",
          );
        await assertReviewPanorama(file.download_url, signal);
        if (!permission() || signal.aborted) return;
      }
      const exact = await getProposal(projectId, selection.id, signal);
      if (!permission() || signal.aborted) return;
      if (
        exact.state !== "draft" ||
        exact.revision !== proposal.revision ||
        exact.proposal_id !== proposal.proposal_id
      )
        throw new Error("The scene proposal changed. Start a fresh review.");
      const base = await canonical.publish({ retainMountedScene: true });
      if (!permission() || signal.aborted) return;
      const links = new Set(
        canonical.pins.flatMap(({ scene_object_id }) => scene_object_id ?? []),
      );
      const objects = foldCommentSceneDiff(
        projectId,
        base.objects,
        proposal.operations,
        assets,
        links,
      );
      actions.provideSceneReview(
        intent,
        base,
        objects,
        proposal.revision,
        collectProposedAnchors(
          commentSceneProposalKey(
            projectId,
            selection.id,
            proposal.proposal_id,
          ),
          proposal,
        ),
        proposal.proposal_id,
        foldViewportAppearance(base.appearance, proposal.operations),
      );
    } catch (error) {
      if (permission() && !signal.aborted)
        actions.setSceneReviewNotice(
          intent,
          error instanceof Error
            ? error.message
            : "Could not prepare the scene review.",
        );
    }
  }

  async function confirm(
    after: ScenePresentation,
    selection?: SavedReviewSelection,
    mayDispatch?: () => boolean,
  ) {
    const access = editorAccess();
    const legacy = "intent" in after ? (after as SceneReviewAfter) : undefined;
    const currentPair = () => {
      if (mayDispatch && !mayDispatch()) return null;
      return selection
        ? actions.getPendingReviewedPair(after, selection)
        : legacy
          ? actions.getReviewedScenePair(legacy)
          : null;
    };
    const pair = currentPair();
    const selected = selection ?? legacy?.intent.selection;
    if (!access || !pair || !selected || pair.projectId !== projectId) return;
    const check = actions.reserveSceneApplyCheck(
      pair,
      access,
      selected,
      after,
      mayDispatch,
    );
    if (!check) return;
    try {
      await confirmReviewed(pair, access, check.isCurrent);
    } finally {
      check.release();
    }

    async function confirmReviewed(
      pair: NonNullable<ReturnType<typeof currentPair>>,
      access: NonNullable<ReturnType<typeof editorAccess>>,
      isCurrent: () => boolean,
    ) {
      const permission = access.isCurrent;
      const signal = legacy?.intent.signal ?? access.signal;
      async function refreshPending(
        includeScene = true,
        isAuthorized = permission,
      ) {
        if (!isAuthorized()) return;
        const peerKeys = [
          ...new Set([pair.pinId, ...(pair.pinIds ?? [])]),
        ].flatMap((pinId) => [
          getGetCommentThreadQueryKey(projectId, pinId),
          getGetPublicCommentThreadQueryKey(projectId, pinId),
        ]);
        // Do not join an uncached peer-thread read that started before the commit.
        await Promise.all(
          peerKeys.map((queryKey) =>
            client.cancelQueries({ queryKey, exact: true }),
          ),
        );
        if (!isAuthorized()) return;
        await Promise.all([
          ...(includeScene
            ? [
                client.invalidateQueries({
                  queryKey: getListSceneObjectsQueryKey(projectId),
                  exact: true,
                }),
              ]
            : []),
          client.invalidateQueries({
            queryKey: getListCommentPinsQueryKey(projectId),
            exact: true,
          }),
          ...peerKeys.map((queryKey) =>
            client.invalidateQueries({ queryKey, exact: true }),
          ),
        ]);
      }
      function rejected(text: string, conflict: boolean) {
        if (legacy) actions.setSceneReviewNotice(legacy.intent, text);
        else {
          actions.reportPendingApplyCheck(pair, text, conflict);
          void refreshPending();
        }
      }
      let diff: CommentSceneDiff;
      try {
        diff = await getProposal(pair.projectId, pair.pinId, signal);
      } catch (error) {
        if (permission() && isCurrent() && currentPair())
          rejected(
            error instanceof Error
              ? error.message
              : "Could not verify the current scene proposal.",
            false,
          );
        return;
      }
      if (!permission() || !isCurrent() || !currentPair()) return;
      if (
        diff.state !== "draft" ||
        diff.revision !== pair.revision ||
        diff.proposal_id !== pair.proposalId
      ) {
        rejected("The scene proposal changed. Start a fresh review.", true);
        return;
      }
      if (
        JSON.stringify(diff.camera_projection) !== JSON.stringify(pair.camera)
      ) {
        rejected(
          "The trajectory or pipeline no longer matches the reviewed definition.",
          true,
        );
        return;
      }
      if (
        pair.structural
          ? !diff.projection ||
            pair.etag !== `"${diff.projection.scene_revision}"`
          : diff.projection !== undefined
      ) {
        rejected(
          "The proposal no longer matches the reviewed scene or files.",
          true,
        );
        return;
      }
      const send: Parameters<
        typeof actions.dispatchSceneReviewApply
      >[1] = async (pair) => {
        // Direct generated client call, with neither a retry nor an abort on panel close.
        const response = await applyCommentSceneDiff(
          pair.projectId,
          pair.pinId,
          {
            ...(pair.proposalId !== undefined && {
              proposal_id: pair.proposalId,
            }),
            revision: pair.revision,
          },
          { headers: { "If-Match": pair.etag } },
        );
        if (response.status !== 200)
          throw new Error("Apply response could not be verified.");
        return response.data;
      };
      let verified = false;
      const refresh: Parameters<
        typeof actions.dispatchSceneReviewApply
      >[2] = async (pair, acknowledged, readAccess, onVerifiedApply) => {
        const permission = readAccess.isCurrent;
        if (!permission()) return "uncertain";
        const reviewed = Number(pair.etag.slice(1, -1));
        const { lidar_timeline: reviewedLidar, ...reviewedTrajectory } =
          pair.camera?.trajectory?.after ?? {};
        const result = await readReviewedProposalResult(
          client,
          pair,
          readAccess,
        );
        if (!result || !permission()) return "uncertain";
        const { canonical, exact, pinId, pinIds } = result;
        const pinVisible = canonical.pins.some(({ id }) => id === pinId);
        const receipt = exact.receipt;
        if (
          acknowledged === undefined &&
          exact.state === "draft" &&
          receipt === null &&
          Array.isArray(exact.operations) &&
          exact.operations.length > 0 &&
          Number.isSafeInteger(exact.revision) &&
          exact.revision >= pair.revision &&
          canonical.revision >= reviewed &&
          pinVisible &&
          (exact.revision > pair.revision || canonical.revision > reviewed)
        ) {
          // Both revisions are checked under the writer lock. Applied rows
          // cannot return to draft, and a newer draft cannot accept the old pair.
          await canonical.publish();
          if (!permission()) return "uncertain";
          verified = true;
          void refreshPending(false, permission);
          return "not-applied";
        }
        if (
          exact.state !== "applied" ||
          exact.revision !== pair.revision ||
          !receipt ||
          receipt.revision !== pair.revision ||
          receipt.reviewed_scene_revision !== reviewed ||
          receipt.applied_scene_revision !== reviewed + 1 ||
          (acknowledged !== undefined &&
            (acknowledged.revision !== receipt.revision ||
              acknowledged.reviewed_scene_revision !== reviewed ||
              acknowledged.applied_scene_revision !==
                receipt.applied_scene_revision)) ||
          canonical.revision < receipt.applied_scene_revision ||
          canonical.pins.some(({ id }) => pinIds.has(id)) ||
          (canonical.revision === receipt.applied_scene_revision &&
            (!matchesReviewedScene(pair.objects, canonical.objects) ||
              (pair.appearance !== undefined &&
                !sameViewportAppearance(
                  pair.appearance,
                  canonical.appearance,
                )) ||
              (pair.camera?.trajectory &&
                JSON.stringify(canonical.trajectory) !==
                  JSON.stringify({
                    ...reviewedTrajectory,
                    revision: canonical.revision,
                  })) ||
              (reviewedLidar &&
                JSON.stringify(canonical.lidar) !==
                  JSON.stringify(reviewedLidar))))
        )
          return "uncertain";
        const base = await canonical.publish();
        if (!permission()) return "uncertain";
        onVerifiedApply?.(base);
        verified = true;
        void refreshPending(false, permission);
        if (reviewedLidar) {
          // Direct track queries also back the ordinary editing commands.
          for (const key of [
            projectKeys.speed,
            projectKeys.aim,
            projectKeys.orientation,
            projectKeys.depthOfField,
          ])
            void client.invalidateQueries({
              queryKey: key(pair.projectId),
              exact: true,
            });
        }
        if (pair.camera?.pipeline) {
          void client.invalidateQueries({
            queryKey: getListJobsQueryKey(),
            exact: true,
          });
          void client.invalidateQueries({
            queryKey: getGetJobQueryKey(pair.camera.pipeline.after.job_id),
            exact: true,
          });
        }
        return "applied";
      };
      if (selection) {
        await actions.dispatchPendingSceneApply(
          after,
          selection,
          send,
          refresh,
          access,
          isCurrent,
        );
        if (permission() && !verified) void refreshPending();
      } else if (legacy)
        await actions.dispatchSceneReviewApply(legacy, send, refresh, access);
    }
  }

  return { review, confirm };
}
