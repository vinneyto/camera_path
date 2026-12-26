import type {
  EditorState,
  EditorStoreApi,
  SavedReviewSelection,
  SceneReviewAfter,
  SceneReviewBase,
  SceneReviewIntent,
  ScenePresentation,
  SceneProposalApplyRecovery,
} from "@camera-path/store/editor-store";
import type { SceneObject, SessionResponse } from "@camera-path/types/api";
import { readDesktopCommentSelection } from "@camera-path/store";
import { readEditorSession } from "@camera-path/api/identity/read-editor-session";
import type { QueryClient } from "@tanstack/react-query";
import {
  createCommentSceneApply,
  type ReviewedScenePair,
  type ReviewedProposalVersion,
  type SceneApplyAccess,
} from "./create-comment-scene-apply";
import { createPendingScenePreviewActions } from "./create-pending-scene-preview-actions";

export function createSceneReviewActions(store: EditorStoreApi) {
  let scope:
    | {
        projectId: string;
        signal: AbortSignal;
        readBase: () => SceneReviewBase | null;
        isCurrent: (pinId: string) => boolean;
        readOnly: boolean;
        refreshAssets?: (
          signal: AbortSignal,
          ownsCandidate: () => boolean,
          rediscover: boolean,
        ) => Promise<void>;
        disconnect: () => void;
      }
    | undefined;
  let controller: AbortController | undefined;
  let authority:
    | {
        access?: SceneApplyAccess;
        disconnect: () => void;
      }
    | undefined;
  const apply = createCommentSceneApply(
    (notice) => store.setState({ sceneReviewNotice: notice }),
    (entries) => store.setState({ sceneProposalApplyRecovery: entries }),
    (notice) => {
      if (store.getState().sceneReviewNotice?.kind !== "rejected")
        store.setState({ sceneReviewNotice: notice });
    },
  );
  const pending = createPendingScenePreviewActions(
    store,
    () => scope?.readBase(),
    (pinId) => scope?.isCurrent(pinId) ?? false,
    getSceneReviewEditor,
    (signal, ownsCandidate, rediscover) => {
      if (!scope?.refreshAssets)
        throw new Error("Scene refresh is unavailable.");
      return scope.refreshAssets(signal, ownsCandidate, rediscover);
    },
  );

  function failSceneReview(intent: SceneReviewIntent, text: string) {
    if (store.getState().sceneReview?.intent !== intent) return;
    if (!apply.isBlocked())
      store.setState({ sceneReviewNotice: { kind: "review", text } });
    endSceneReview(intent);
  }

  function selected(state: EditorState, layout: SceneReviewIntent["layout"]) {
    return layout === "mobile"
      ? state.mobilePointSelection
      : readDesktopCommentSelection(state);
  }

  function endSceneReview(intent: SceneReviewIntent) {
    const state = store.getState();
    if (state.sceneReview?.intent !== intent) return;
    const retired = controller;
    controller = undefined;
    store.setState({
      sceneReview: null,
      sceneWriteEpoch: state.sceneWriteEpoch + 1,
    });
    retired?.abort();
  }

  function baseMatches(intent: SceneReviewIntent, base: SceneReviewBase) {
    const canonical = scope?.isCurrent(intent.selection.id)
      ? scope.readBase()
      : null;
    return canonical?.etag === base.etag;
  }

  function getReviewedScenePair(
    after: SceneReviewAfter,
    versioned = false,
  ): ReviewedScenePair | null {
    const review = store.getState().sceneReview;
    if (
      review?.after !== after ||
      !!after.intent.versionId !== versioned ||
      !review.rendered ||
      !review.snapshot?.revision ||
      !baseMatches(after.intent, review.snapshot.base)
    )
      return null;
    return {
      projectId: after.intent.projectId,
      pinId: after.intent.selection.id,
      etag: review.snapshot.base.etag,
      revision: review.snapshot.revision,
      objects: review.snapshot.presentation.objects,
    };
  }

  function getReviewedProposalVersion(
    after: SceneReviewAfter,
  ): ReviewedProposalVersion | null {
    const pair = getReviewedScenePair(after, true);
    const versionId = after.intent.versionId;
    const reviewToken = store.getState().sceneReview?.snapshot?.reviewToken;
    return pair && versionId && reviewToken
      ? { ...pair, versionId, reviewToken }
      : null;
  }

  function getSceneReviewEditor(projectId: string) {
    const access = authority?.access;
    return access?.projectId === projectId && access.isCurrent()
      ? access
      : undefined;
  }

  return {
    ...pending,
    connectSceneReviewAuthority(projectId: string, client: QueryClient) {
      authority?.disconnect();
      let session: SessionResponse | undefined;
      let stamp: AbortController | undefined;
      const lease: NonNullable<typeof authority> = {
        disconnect() {
          if (authority !== lease) return;
          authority = undefined;
          unsubscribe();
          stamp?.abort();
          const intent = store.getState().sceneReview?.intent;
          if (intent) endSceneReview(intent);
          pending.clearPendingScenePreview({ resetPresence: true });
          pending.clearSceneApplyHandoff();
          pending.clearPendingApplyConflicts();
          apply.setEditor(undefined);
        },
      };
      function syncSession() {
        if (authority !== lease) return;
        const next = readEditorSession(client);
        if (session === next) return;
        session = next;
        stamp?.abort();
        const intent = store.getState().sceneReview?.intent;
        if (intent) endSceneReview(intent);
        pending.clearPendingScenePreview({ resetPresence: true });
        pending.clearSceneApplyHandoff();
        pending.clearPendingApplyConflicts();
        stamp = next ? new AbortController() : undefined;
        const signal = stamp?.signal;
        lease.access =
          next && signal
            ? {
                projectId,
                subject: next.user_id,
                sessionId: next.session_id,
                signal,
                isCurrent: () =>
                  authority === lease &&
                  !signal.aborted &&
                  readEditorSession(client) === next,
              }
            : undefined;
        apply.setEditor(lease.access);
      }
      authority = lease;
      const unsubscribe = client.getQueryCache().subscribe(syncSession);
      syncSession();
      return lease.disconnect;
    },
    getSceneReviewEditor,
    connectSceneReview(
      projectId: string,
      readBase: () => SceneReviewBase | null,
      isCurrent: (pinId: string) => boolean = () => true,
      refreshAssets?: NonNullable<typeof scope>["refreshAssets"],
      readOnly = false,
    ) {
      scope?.disconnect();
      const lifetime = new AbortController();
      const unsubscribe = store.subscribe((state, previous) => {
        const intent = state.sceneReview?.intent;
        if (intent && selected(state, intent.layout) !== intent.selection)
          endSceneReview(intent);
        if (state.pendingScenePreview === previous.pendingScenePreview)
          pending.checkPendingScenePreview(state);
      });
      const lease = {
        projectId,
        signal: lifetime.signal,
        readBase,
        isCurrent,
        readOnly,
        refreshAssets,
        disconnect() {
          if (scope !== lease) return;
          scope = undefined;
          lifetime.abort();
          unsubscribe();
          const intent = store.getState().sceneReview?.intent;
          if (intent) endSceneReview(intent);
          pending.clearPendingScenePreview();
          pending.clearSceneApplyHandoff();
          store.setState({ sceneReviewAvailable: false });
        },
      };
      scope = lease;
      store.setState({ sceneReviewAvailable: true });
      return {
        disconnect: lease.disconnect,
        checkCanonical() {
          if (scope === lease) pending.checkPendingScenePreview();
          const review = store.getState().sceneReview;
          if (
            scope === lease &&
            review &&
            (!isCurrent(review.intent.selection.id) ||
              (review.snapshot &&
                !baseMatches(review.intent, review.snapshot.base)))
          )
            failSceneReview(
              review.intent,
              "The project changed. Start a fresh review.",
            );
        },
      };
    },
    beginSceneReview(
      projectId: string,
      layout: SceneReviewIntent["layout"],
      selection: SavedReviewSelection,
      versionId?: string,
    ) {
      const state = store.getState();
      if (
        scope?.projectId !== projectId ||
        scope.readOnly ||
        state.sceneReview ||
        state.sceneApplyHandoff ||
        apply.isBlocked() ||
        selection.kind !== "comment" ||
        selected(state, layout) !== selection ||
        !scope.isCurrent(selection.id) ||
        state.camera.cameraMode !== "orbit" ||
        (versionId !== undefined && state.tool.activeTool !== null) ||
        state.playback.playing
      )
        return null;
      controller = new AbortController();
      const intent: SceneReviewIntent = {
        projectId,
        layout,
        selection,
        signal: controller.signal,
        versionId,
      };
      // One synchronous transition, before returning to the caller that starts I/O.
      // In particular, do not call setActiveTool: it closes mobile selection.
      store.setState({
        sceneReview: { intent, snapshot: null, after: null, rendered: false },
        sceneReviewNotice: null,
        sceneWriteEpoch: state.sceneWriteEpoch + 1,
        tool: { activeTool: null, pendingCloud: null },
      });
      return intent.signal.aborted ? null : intent;
    },
    provideSceneReview(
      intent: SceneReviewIntent,
      base: SceneReviewBase,
      objects: readonly SceneObject[] | ScenePresentation,
      revision?: number,
      reviewToken?: string,
      before?: ScenePresentation,
    ) {
      const review = store.getState().sceneReview;
      if (review?.intent !== intent || review.snapshot) return false;
      if (
        !baseMatches(intent, base) ||
        scope?.readBase()?.objects !== base.objects
      ) {
        failSceneReview(intent, "The project changed. Start a fresh review.");
        return false;
      }
      const presentation =
        "objects" in objects ? objects : { objects: objects.slice() };
      store.setState({
        sceneReview: {
          intent,
          snapshot: {
            base: { ...base },
            before,
            presentation,
            revision,
            reviewToken,
          },
          after: { intent, ...presentation },
          rendered: false,
        },
      });
      return true;
    },
    setSceneReviewSide(intent: SceneReviewIntent, side: "before" | "after") {
      const review = store.getState().sceneReview;
      if (
        review?.intent !== intent ||
        !review.snapshot ||
        Boolean(review.after) === (side === "after")
      )
        return;
      if (!baseMatches(intent, review.snapshot.base))
        return endSceneReview(intent);
      store.setState({
        sceneReview: {
          ...review,
          after:
            side === "after"
              ? { intent, ...review.snapshot.presentation }
              : null,
          rendered: false,
        },
      });
    },
    recordSceneReviewFrame(after: ScenePresentation, assetsReady = true) {
      pending.recordPendingSceneFrame(after, assetsReady);
      const review = store.getState().sceneReview;
      if (
        review?.after !== after ||
        !assetsReady ||
        review.rendered ||
        !review.snapshot ||
        !baseMatches(review.after.intent, review.snapshot.base)
      )
        return;
      store.setState({ sceneReview: { ...review, rendered: true } });
    },
    invalidateSceneReviewFrame(after: ScenePresentation) {
      pending.invalidatePendingSceneFrame(after);
      const review = store.getState().sceneReview;
      if (review?.after === after && review.rendered)
        store.setState({ sceneReview: { ...review, rendered: false } });
    },
    getReviewedScenePair,
    getReviewedProposalVersion,
    async dispatchCommentProposalApply(
      after: SceneReviewAfter,
      send: Parameters<typeof apply.dispatchVersion>[1],
      refresh: Parameters<typeof apply.dispatchVersion>[2],
      access: SceneApplyAccess,
    ) {
      const pair = getReviewedProposalVersion(after);
      if (
        !pair ||
        apply.isBlocked() ||
        apply.hasUnresolvedVersion(pair) ||
        !access.isCurrent()
      )
        return;
      const origin = scope;
      let firstRead = true;
      await apply.dispatchVersion(
        pair,
        send,
        (reviewed, acknowledged, editor) => {
          const viewport = firstRead && editor === access ? origin : scope;
          firstRead = false;
          if (viewport !== scope || viewport?.projectId !== editor.projectId)
            return Promise.resolve("uncertain");
          const signal = AbortSignal.any([editor.signal, viewport.signal]);
          return refresh(reviewed, acknowledged, {
            ...editor,
            signal,
            isCurrent: () => !signal.aborted && editor.isCurrent(),
          });
        },
        access,
        () => !!getReviewedProposalVersion(after),
      );
      endSceneReview(after.intent);
      return origin === scope && access.isCurrent();
    },
    async dispatchPendingSceneApply(
      presentation: ScenePresentation,
      selection: SavedReviewSelection,
      send: Parameters<typeof apply.dispatch>[1],
      refresh: Parameters<typeof apply.dispatch>[2],
      access: SceneApplyAccess,
    ) {
      const pair = pending.getPendingReviewedPair(presentation, selection);
      if (!pair || apply.isBlocked() || !access.isCurrent()) return;
      let handoff: ReturnType<typeof pending.holdAppliedPresentation>;
      const outcome = await apply.dispatch(
        pair,
        (reviewed) => {
          const response = send(reviewed);
          handoff = pending.holdAppliedPresentation(
            reviewed,
            access,
            presentation,
          );
          return response;
        },
        async (reviewed, acknowledged, editor) => {
          const outcome = await refresh(
            reviewed,
            acknowledged,
            editor,
            handoff?.verified,
          );
          if (outcome === "not-applied") handoff?.reject();
          return outcome;
        },
        access,
        () => !!pending.getPendingReviewedPair(presentation, selection),
      );
      const notice = store.getState().sceneReviewNotice;
      if (
        access.isCurrent() &&
        notice?.kind === "rejected" &&
        notice.conflict &&
        notice.pinId === pair.pinId &&
        notice.pair.etag === pair.etag &&
        notice.pair.revision === pair.revision
      )
        pending.recordPendingApplyConflict(pair, notice.text);
      if (outcome === "rejected") handoff?.reject();
    },
    reportPendingApplyCheck(
      { pinId, etag, revision }: ReviewedScenePair,
      text: string,
      conflict: boolean,
    ) {
      if (!apply.isBlocked())
        store.setState({
          sceneReviewNotice: {
            pinId,
            conflict,
            kind: "rejected",
            text,
            pair: { etag, revision },
          },
        });
    },
    async dispatchSceneReviewApply(
      after: SceneReviewAfter,
      send: Parameters<typeof apply.dispatch>[1],
      refresh: Parameters<typeof apply.dispatch>[2],
      access: SceneApplyAccess,
    ) {
      const pair = getReviewedScenePair(after);
      if (!pair || apply.isBlocked() || !access.isCurrent()) return;
      await apply.dispatch(
        pair,
        send,
        refresh,
        access,
        () => !!getReviewedScenePair(after),
      );
      endSceneReview(after.intent);
    },
    async retrySceneReviewRefresh(
      projectId: string,
      target?: Pick<SceneProposalApplyRecovery, "pinId" | "versionId">,
    ) {
      const access = getSceneReviewEditor(projectId);
      // Legacy reconciliation reads canonical data under editor authority.
      // Only an exact version readback also publishes into a live viewport.
      if (access && (!target || scope?.projectId === projectId))
        await apply.retryRefresh(access, target);
    },
    setSceneReviewNotice(intent: SceneReviewIntent, notice: string) {
      failSceneReview(intent, notice);
    },
    dismissSceneReviewNotice() {
      if (!apply.isBlocked()) store.setState({ sceneReviewNotice: null });
    },
    endSceneReview,
  };
}
