"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEditorActions } from "./actions-provider";
import { useProjectId } from "@camera-path/store";
import { useSceneReview } from "@camera-path/store/use-scene-review";
import type {
  SavedReviewSelection,
  SceneReviewAfter,
  SceneReviewIntent,
} from "@camera-path/store/editor-store";
import type {
  CommentProposalVersion,
  LibraryAsset,
} from "@camera-path/types/api";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { REVIEWED_COMMENT_SESSION_HEADER } from "@camera-path/api/identity/reviewed-comment-session";
import {
  applyCommentProposalVersion,
  getCommentProposalVersion,
  getLibraryAsset,
  getListCommentProposalVersionsQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import { verifyCommentProposalReceipt } from "./verify-comment-proposal-receipt";
import { assertReviewPanorama } from "@camera-path/api/resources/assert-review-panorama";

export function useCommentProposalSceneReview() {
  const actions = useEditorActions();
  const client = useQueryClient();
  const projectId = useProjectId();
  const review = useSceneReview();
  const { canEdit, userId } = useAuth();

  function editorAccess() {
    const access = actions.getSceneReviewEditor(projectId);
    return canEdit && access?.subject === userId ? access : undefined;
  }

  function refreshHistory(pinId: string) {
    return client.invalidateQueries({
      queryKey: getListCommentProposalVersionsQueryKey(projectId, pinId),
    });
  }

  function start(
    layout: "desktop" | "mobile",
    selection: SavedReviewSelection,
    proposal: CommentProposalVersion,
  ) {
    const access = editorAccess();
    if (!access || proposal.state !== "pending" || !proposal.review_token)
      return;
    const { version_id: versionId } = proposal;
    const reviewToken = proposal.review_token;
    const pinId = selection.id;
    const intent = actions.beginSceneReview(
      projectId,
      layout,
      selection,
      versionId,
    );
    if (!intent) return;
    const signal = AbortSignal.any([intent.signal, access.signal]);
    const permission = () => !signal.aborted && access.isCurrent();
    void load(intent);
    return () => actions.endSceneReview(intent);

    async function load(intent: SceneReviewIntent) {
      try {
        const assets = new Map(
          await Promise.all(
            [
              ...new Set(proposal.asset_files.map(({ asset_id }) => asset_id)),
            ].map(async (id): Promise<[string, LibraryAsset]> => {
              const result = await getLibraryAsset(id, { signal });
              if (result.status !== 200 || result.data.id !== id)
                throw new Error("An exact proposal asset is unavailable.");
              return [id, result.data];
            }),
          ),
        );
        if (!permission()) return;
        const [canonical, exact] = await Promise.all([
          readSceneReviewCanonical(client, projectId, pinId, {
            signal,
            permission,
            readThread: false,
          }),
          getCommentProposalVersion(projectId, pinId, versionId, { signal }),
        ]);
        if (!permission()) return;
        if (
          exact.status !== 200 ||
          exact.data.version.version_id !== versionId ||
          exact.data.version.message_id !== proposal.message_id
        )
          throw new Error("This proposal version is unavailable.");
        const version = exact.data.version;
        if (
          version.state !== "pending" ||
          version.review_token !== reviewToken
        ) {
          actions.setSceneReviewNotice(
            intent,
            "This proposal is no longer ready to preview.",
          );
          void refreshHistory(pinId);
          return;
        }
        if (
          exact.data.scene_revision !== canonical.revision ||
          !canonical.pins.some(({ id }) => id === pinId)
        )
          throw new Error(
            "The saved scene changed during review. Preview this version again.",
          );
        for (const op of version.operations) {
          if (op.op !== "set_skybox" || !op.asset) continue;
          const file = assets
            .get(op.asset.asset_id)
            ?.files.find(({ id }) => id === op.asset?.file_id);
          if (!file?.download_url)
            throw new Error("The exact panorama is unavailable.");
          await assertReviewPanorama(file.download_url, signal);
          if (!permission()) return;
        }
        const base = await canonical.publish({ retainMountedScene: true });
        if (!permission()) return;
        const links = new Set(
          canonical.pins.flatMap(
            ({ scene_object_id }) => scene_object_id ?? [],
          ),
        );
        const objects = foldCommentSceneDiff(
          projectId,
          base.objects,
          version.operations,
          assets,
          links,
        );
        actions.provideSceneReview(
          intent,
          base,
          objects,
          version.number,
          reviewToken,
        );
      } catch (error) {
        if (permission())
          actions.setSceneReviewNotice(
            intent,
            error instanceof Error
              ? error.message
              : "Could not preview this proposal version.",
          );
      }
    }
  }

  async function apply(after: SceneReviewAfter) {
    const access = editorAccess();
    const sessionId = access?.sessionId;
    if (!access || !sessionId) return;
    await actions.dispatchCommentProposalApply(
      after,
      async (pair) => {
        // Neither the latest version nor a mutable project revision participates in this write.
        const response = await applyCommentProposalVersion(
          pair.projectId,
          pair.pinId,
          pair.versionId,
          { review_token: pair.reviewToken },
          { headers: { [REVIEWED_COMMENT_SESSION_HEADER]: sessionId } },
        );
        if (
          response.status !== 200 ||
          response.data.version_id !== pair.versionId
        )
          throw new Error("Could not verify the exact Apply receipt.");
        return response.data;
      },
      async (pair, acknowledged, { isCurrent: permission, signal }) => {
        const exact = await getCommentProposalVersion(
          pair.projectId,
          pair.pinId,
          pair.versionId,
          { signal },
        );
        if (
          !permission() ||
          exact.status !== 200 ||
          exact.data.version.state !== "applied"
        )
          return "uncertain";
        const canonical = await readSceneReviewCanonical(
          client,
          pair.projectId,
          pair.pinId,
          { permission, signal, readThread: false },
        );
        if (
          !permission() ||
          !verifyCommentProposalReceipt(
            pair.versionId,
            exact.data,
            canonical.revision,
            acknowledged,
          )
        )
          return "uncertain";
        await canonical.publish();
        if (!permission()) return "uncertain";
        void refreshHistory(pair.pinId);
        return "applied";
      },
      access,
    );
    if (access.isCurrent()) {
      void refreshHistory(after.intent.selection.id);
      void client.invalidateQueries({
        queryKey: getListSceneObjectsQueryKey(projectId),
        exact: true,
      });
    }
  }

  return { start, apply, review };
}
