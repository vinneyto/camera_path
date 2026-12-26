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
  CommentSceneProposal,
  CommentProposalVersion,
} from "@camera-path/types/api";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { REVIEWED_COMMENT_SESSION_HEADER } from "@camera-path/api/identity/reviewed-comment-session";
import {
  applyCommentProposalVersion,
  getCommentProposalVersion,
  listPendingCommentSceneDiffs,
  getListCommentProposalVersionsQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import { composeCommentSceneDiffs } from "./compose-comment-scene-diffs";
import { verifyCommentProposalReceipt } from "./verify-comment-proposal-receipt";
import { readPendingSceneAssets } from "./read-pending-scene-assets";

export function useCommentProposalSceneReview() {
  const actions = useEditorActions();
  const client = useQueryClient();
  const projectId = useProjectId();
  const review = useSceneReview();
  const { canEdit, userId, sessionId: renderedSessionId } = useAuth();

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
    const sessionId = access?.sessionId;
    if (
      !access ||
      !sessionId ||
      sessionId !== renderedSessionId ||
      proposal.state !== "pending" ||
      !proposal.review_token
    )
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
    void load(intent, sessionId);
    return () => actions.endSceneReview(intent);

    async function load(intent: SceneReviewIntent, sessionId: string) {
      try {
        const discover = () =>
          listPendingCommentSceneDiffs(projectId, { signal });
        const [canonical, exact, discovery] = await Promise.all([
          readSceneReviewCanonical(client, projectId, pinId, {
            signal,
            permission,
            readThread: false,
          }),
          getCommentProposalVersion(projectId, pinId, versionId, {
            signal,
            headers: { [REVIEWED_COMMENT_SESSION_HEADER]: sessionId },
          }),
          discover(),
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
          discovery.status !== 200 ||
          discovery.data.scene_revision !== canonical.revision ||
          !canonical.pins.some(({ id }) => id === pinId)
        )
          throw new Error(
            "The saved scene changed during review. Preview this version again.",
          );
        const selected: CommentSceneProposal = {
          pin_id: pinId,
          state: "draft",
          receipt: null,
          revision: version.number,
          operations: version.operations,
        };
        const neighbors = discovery.data.proposals.filter(
          (draft) => draft.pin_id !== pinId,
        );
        const assets = await readPendingSceneAssets(
          { ...discovery.data, proposals: [selected, ...neighbors] },
          signal,
        );
        if (!permission()) return;
        const confirmed = await discover();
        if (!permission()) return;
        if (
          confirmed.status !== 200 ||
          JSON.stringify(confirmed.data) !== JSON.stringify(discovery.data)
        )
          throw new Error(
            "Pending proposals changed during review. Preview this version again.",
          );
        const base = await canonical.publish({ retainMountedScene: true });
        if (!permission()) return;
        const composition = composeCommentSceneDiffs(
          projectId,
          base.objects,
          neighbors,
          assets,
          {
            exact: { ...selected, versionId },
            pinLinks: new Set(discovery.data.protected_object_ids),
          },
        );
        const status = composition.status.get(pinId);
        if (status?.state !== "included")
          throw new Error(
            status?.reason ?? "The exact proposal could not be previewed.",
          );
        actions.provideSceneReview(
          intent,
          base,
          {
            objects: composition.after,
            recreatedIds: composition.afterRecreatedIds,
            draftPlacements: composition.afterPlacements,
          },
          version.number,
          reviewToken,
          {
            objects: composition.before,
            recreatedIds: composition.beforeRecreatedIds,
            draftPlacements: composition.beforePlacements,
          },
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
    const attached = await actions.dispatchCommentProposalApply(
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
          !response.data ||
          response.data.version_id !== pair.versionId ||
          !Number.isSafeInteger(response.data.applied_scene_revision) ||
          response.data.applied_scene_revision <=
            Number(pair.etag.slice(1, -1)) ||
          response.headers.get("ETag") !==
            `"${response.data.applied_scene_revision}"`
        )
          throw new Error("Could not verify the exact Apply receipt.");
        return response.data;
      },
      async (
        pair,
        acknowledged,
        { isCurrent: permission, signal, sessionId: readSessionId },
      ) => {
        // A validated POST receipt is definitive, even when deleting the pin
        // later cascades the version away. Without it, only the exact stored
        // receipt can prove success: a missing version cannot distinguish a
        // lost commit acknowledgement from a write that never ran.
        // Same-editor recovery may run under a newly confirmed session. Bind
        // only its GET to that authority; never reuse it to resend the POST.
        let exact;
        if (!acknowledged) {
          if (!readSessionId) return "uncertain";
          exact = await getCommentProposalVersion(
            pair.projectId,
            pair.pinId,
            pair.versionId,
            {
              signal,
              headers: { [REVIEWED_COMMENT_SESSION_HEADER]: readSessionId },
            },
          );
        }
        if (!permission() || (exact && exact.status !== 200))
          return "uncertain";
        const canonical = await readSceneReviewCanonical(
          client,
          pair.projectId,
          pair.pinId,
          { permission, signal, readThread: false },
        );
        if (
          !permission() ||
          (acknowledged
            ? canonical.revision < acknowledged.applied_scene_revision
            : !exact ||
              !verifyCommentProposalReceipt(
                pair.versionId,
                exact.data,
                canonical.revision,
                Number(pair.etag.slice(1, -1)),
              ))
        )
          return "uncertain";
        // Use the current canonical scene, never the composed preview or the
        // historical effect of the exact proposal after later real edits.
        await canonical.publish();
        if (!permission()) return "uncertain";
        void refreshHistory(pair.pinId);
        return "applied";
      },
      access,
    );
    if (attached && access.isCurrent()) {
      void refreshHistory(after.intent.selection.id);
      void client.invalidateQueries({
        queryKey: getListSceneObjectsQueryKey(projectId),
        exact: true,
      });
    }
  }

  return { start, apply, review };
}
