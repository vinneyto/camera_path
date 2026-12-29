import type {
  EditorState,
  EditorStoreApi,
  SavedReviewSelection,
  SceneApplyHandoff,
  SceneReviewAfter,
  SceneReviewBase,
  SceneReviewIntent,
  SceneReviewNotice,
  ScenePresentation,
} from "@camera-path/store/editor-store";
import type { SceneObject, SessionResponse } from "@camera-path/types/api";
import { sameViewportAppearance } from "@camera-path/types/same-viewport-appearance";
import { readDesktopCommentSelection } from "@camera-path/store";
import { readEditorSession } from "@camera-path/api/identity/read-editor-session";
import type { QueryClient } from "@tanstack/react-query";
import {
  createCommentSceneApply,
  type ReviewedScenePair,
  type SceneApplyAccess,
} from "./create-comment-scene-apply";
import {
  createPendingScenePreviewActions,
  type CommentAfterBase,
} from "./create-pending-scene-preview-actions";
import { commentSceneProposalKey } from "./comment-scene-proposal-key";

export function createSceneReviewActions(store: EditorStoreApi) {
  let scope:
    | {
        projectId: string;
        readBase: () => SceneReviewBase | null;
        readCommentAfterBase?: (
          previous: SceneReviewBase,
          revision: number,
          trajectory: SceneApplyHandoff["heldTrajectory"],
        ) => CommentAfterBase | undefined;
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
  const apply = createCommentSceneApply((notice) =>
    store.setState({ sceneReviewNotice: notice }),
  );
  const checking = new Map<
    string,
    {
      access: SceneApplyAccess;
      owner: NonNullable<typeof scope>;
      presentation: ScenePresentation;
      pinIds: readonly string[];
      etag: string;
      revision: number;
      mayDispatch?: () => boolean;
      unsubscribe: () => void;
    }
  >();
  const checkListeners = new Set<() => void>();
  function notifyApplyChecks() {
    checkListeners.forEach((listen) => listen());
  }
  function clearApplyChecks() {
    if (!checking.size) return;
    for (const check of checking.values()) check.unsubscribe();
    checking.clear();
    notifyApplyChecks();
  }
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
    (previous, revision, trajectory) =>
      scope?.readCommentAfterBase?.(previous, revision, trajectory),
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
    return (
      canonical?.etag === base.etag &&
      sameViewportAppearance(canonical.appearance, base.appearance)
    );
  }

  function getReviewedScenePair(
    after: SceneReviewAfter,
  ): ReviewedScenePair | null {
    const review = store.getState().sceneReview;
    if (
      review?.after !== after ||
      !review.rendered ||
      !review.snapshot?.revision ||
      !baseMatches(after.intent, review.snapshot.base)
    )
      return null;
    return {
      projectId: after.intent.projectId,
      pinId: after.intent.selection.id,
      ...(review.snapshot.proposalId !== undefined && {
        proposalId: review.snapshot.proposalId,
      }),
      etag: review.snapshot.base.etag,
      revision: review.snapshot.revision,
      objects: review.snapshot.objects,
      appearance: review.snapshot.appearance,
      ...(after.draftAnchors?.length && { createsAnchors: true as const }),
    };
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
          clearApplyChecks();
          apply.setEditor(undefined);
        },
      };
      function syncSession() {
        if (authority !== lease) return;
        const next = readEditorSession(client);
        if (session === next) return;
        session = next;
        clearApplyChecks();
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
      readCommentAfterBase?: NonNullable<typeof scope>["readCommentAfterBase"],
    ) {
      scope?.disconnect();
      const unsubscribe = store.subscribe((state, previous) => {
        const intent = state.sceneReview?.intent;
        if (intent && selected(state, intent.layout) !== intent.selection)
          endSceneReview(intent);
        if (state.pendingScenePreview === previous.pendingScenePreview)
          pending.checkPendingScenePreview(state, previous);
      });
      const lease = {
        projectId,
        readBase,
        isCurrent,
        readOnly,
        refreshAssets,
        readCommentAfterBase,
        disconnect() {
          if (scope !== lease) return;
          scope = undefined;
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
        state.playback.playing
      )
        return null;
      controller = new AbortController();
      const intent: SceneReviewIntent = {
        projectId,
        layout,
        selection,
        signal: controller.signal,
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
      objects: readonly SceneObject[],
      revision?: number,
      draftAnchors?: ScenePresentation["draftAnchors"],
      proposalId?: string,
      appearance?: ScenePresentation["appearance"],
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
      const derived = objects.slice();
      store.setState({
        sceneReview: {
          intent,
          snapshot: {
            base: { ...base },
            objects: derived,
            revision,
            proposalId,
            draftAnchors,
            appearance,
          },
          after: { intent, objects: derived, draftAnchors, appearance },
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
              ? {
                  intent,
                  objects: review.snapshot.objects,
                  draftAnchors: review.snapshot.draftAnchors,
                  appearance: review.snapshot.appearance,
                }
              : null,
          rendered: false,
        },
      });
    },
    recordSceneReviewFrame(
      after: ScenePresentation,
      assetsReady = true,
      trajectory: NonNullable<
        ScenePresentation["trajectory"]
      > | null = after.trajectory ?? null,
      rendererCurrent?: () => boolean,
    ) {
      pending.recordPendingSceneFrame(
        after,
        assetsReady,
        trajectory,
        rendererCurrent,
      );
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
    invalidateSceneReviewFrame(
      after: ScenePresentation,
      stage?: "initial-asset-load",
    ) {
      pending.invalidatePendingSceneFrame(after, stage);
      const review = store.getState().sceneReview;
      if (review?.after === after && review.rendered)
        store.setState({ sceneReview: { ...review, rendered: false } });
    },
    getReviewedScenePair,
    subscribeSceneApplyChecks(listener: () => void) {
      checkListeners.add(listener);
      return () => {
        checkListeners.delete(listener);
      };
    },
    isSceneApplyChecking(presentation: ScenePresentation, pinId: string) {
      for (const check of checking.values()) {
        if (
          check.presentation === presentation &&
          check.owner === scope &&
          check.access.isCurrent() &&
          (check.mayDispatch?.() ?? true) &&
          check.pinIds.includes(pinId)
        )
          return true;
      }
      return false;
    },
    reserveSceneApplyCheck(
      pair: ReviewedScenePair,
      access: SceneApplyAccess,
      selection: SavedReviewSelection,
      presentation: ScenePresentation,
      mayDispatch?: () => boolean,
    ) {
      const owner = scope;
      const currentPresentation = (state: EditorState) =>
        "intent" in presentation
          ? state.sceneReview?.after
          : state.pendingScenePreview?.presentation;
      if (
        owner?.projectId !== pair.projectId ||
        apply.isBlocked() ||
        mayDispatch?.() === false ||
        getSceneReviewEditor(pair.projectId) !== access ||
        currentPresentation(store.getState()) !== presentation
      )
        return;
      const key = commentSceneProposalKey(
        pair.projectId,
        pair.pinId,
        pair.proposalId,
      );
      const previous = checking.get(key);
      // Peer pins on one presentation share a preflight, even if the initiating
      // pin left it. A replacement presentation is independently reviewable.
      if (
        previous?.access === access &&
        previous.owner === owner &&
        previous.presentation === presentation &&
        previous.etag === pair.etag &&
        previous.revision === pair.revision &&
        (previous.mayDispatch?.() ?? true)
      )
        return;
      previous?.unsubscribe();
      const layout =
        store.getState().mobilePointSelection === selection
          ? "mobile"
          : "desktop";
      let retired = false;
      const unsubscribe = store.subscribe((state) => {
        if (
          selected(state, layout) !== selection ||
          currentPresentation(state) !== presentation
        )
          retired = true;
      });
      const check = {
        access,
        owner,
        presentation,
        pinIds: pair.pinIds ?? [pair.pinId],
        etag: pair.etag,
        revision: pair.revision,
        mayDispatch,
        unsubscribe,
      };
      checking.set(key, check);
      notifyApplyChecks();
      return {
        isCurrent: () =>
          !retired &&
          (mayDispatch?.() ?? true) &&
          checking.get(key) === check &&
          scope === owner &&
          access.isCurrent() &&
          currentPresentation(store.getState()) === presentation &&
          selected(store.getState(), layout) === selection,
        release() {
          unsubscribe();
          if (checking.get(key) !== check) return;
          checking.delete(key);
          notifyApplyChecks();
        },
      };
    },
    async dispatchPendingSceneApply(
      presentation: ScenePresentation,
      selection: SavedReviewSelection,
      send: Parameters<typeof apply.dispatch>[1],
      refresh: Parameters<typeof apply.dispatch>[2],
      access: SceneApplyAccess,
      mayDispatch?: () => boolean,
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
        () =>
          (!mayDispatch || mayDispatch()) &&
          !!pending.getPendingReviewedPair(presentation, selection),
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
    async retrySceneReviewRefresh(projectId: string) {
      const access = getSceneReviewEditor(projectId);
      if (access) await apply.retryRefresh(access);
    },
    setSceneReviewNotice(intent: SceneReviewIntent, notice: string) {
      failSceneReview(intent, notice);
    },
    dismissSceneReviewNotice() {
      if (!apply.isBlocked()) store.setState({ sceneReviewNotice: null });
    },
    expireSceneApplyNotice(notice: SceneReviewNotice) {
      // The store can change before React cleans up the old banner's effect.
      store.setState((state) =>
        notice.kind === "applied" && state.sceneReviewNotice === notice
          ? { sceneReviewNotice: null }
          : state,
      );
    },
    endSceneReview,
  };
}
