"use client";

import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import {
  getGetSceneHistoryQueryKey,
  getSceneHistory,
  replaySceneEdit,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
  observeProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { SCENE_HISTORY_SESSION_HEADER } from "@camera-path/api/identity/scene-history-session";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { readDesktopCommentSelection } from "@camera-path/store/read-desktop-comment-selection";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { SceneHistory } from "@camera-path/types/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

export function useSceneHistoryShortcuts(projectId: string, active: boolean) {
  const { canEdit, editorSettingsAuth } = useAuth();
  const authority = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    editorSettingsAuth.read,
  );
  const sessionId = authority.kind === "editor" ? authority.sessionId : null;
  const client = useQueryClient();
  const store = useEditorStoreApi();
  const mobile = useMobileScene();
  const allowed = useSceneWriteGuard();
  const busy = useRef(false);
  const revision = useSyncExternalStore(
    (listener) => observeProjectRevision(projectId, listener),
    () => getLatestObservedProjectRevision(projectId),
    () => -1,
  );
  const enabled = active && canEdit && !!sessionId && !mobile;
  type ReviewedHistory = { authority: typeof authority; history: SceneHistory };
  useQuery<ReviewedHistory | null>({
    queryKey: [...getGetSceneHistoryQueryKey(projectId), sessionId, revision],
    queryFn: async ({ signal }) => {
      if (!sessionId || editorSettingsAuth.read() !== authority) return null;
      try {
        const result = await getSceneHistory(projectId, {
          signal,
          headers: { [SCENE_HISTORY_SESSION_HEADER]: sessionId },
        });
        if (
          result.status !== 200 ||
          signal.aborted ||
          editorSettingsAuth.read() !== authority
        )
          return null;
        return { authority, history: result.data };
      } catch (error) {
        // Replace rather than keep successful private data after scoped denial.
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }
    },
    retry: false,
    // The accepted authority object is a lease, not deeply equal query data.
    structuralSharing: false,
    enabled,
  });

  useLayoutEffect(() => {
    if (!enabled || !sessionId) return;
    const initiatingSession = sessionId;
    let mounted = true;
    const listeners = new AbortController();
    const contacts = new Set<number>();
    const pointerOptions = { capture: true, signal: listeners.signal };
    function pointerDown(event: PointerEvent) {
      contacts.add(event.pointerId);
    }
    function pointerEnd(event: PointerEvent) {
      contacts.delete(event.pointerId);
    }
    function current() {
      return mounted && editorSettingsAuth.read() === authority;
    }
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.altKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "z" ||
        event
          .composedPath()
          .some(
            (target) =>
              target instanceof Element &&
              !!target.closest(
                "input, textarea, select, [contenteditable], [role=textbox], [role=dialog], [data-scene-annotation]",
              ),
          )
      )
        return;
      const state = store.getState();
      const { activeTool, commentPlacementModifier } = state.tool;
      // Holding Ctrl/Cmd only shows a placement preview. A live pointer
      // contact, an opened draft, or an explicitly active tool still owns input.
      const idlePlacement =
        activeTool === "comment" &&
        contacts.size === 0 &&
        ((commentPlacementModifier === "Control" && event.ctrlKey) ||
          (commentPlacementModifier === "Meta" && event.metaKey));
      if (
        !current() ||
        !allowed() ||
        busy.current ||
        client.isMutating() ||
        (activeTool && !idlePlacement) ||
        readDesktopCommentSelection(state) ||
        state.heldCommentAfter ||
        state.sceneApplyHandoff ||
        state.sceneReviewNotice?.kind === "pending" ||
        state.sceneReviewNotice?.kind === "uncertain"
      )
        return;
      const observed = getLatestObservedProjectRevision(projectId);
      const key = [
        ...getGetSceneHistoryQueryKey(projectId),
        initiatingSession,
        observed,
      ];
      const reviewed = client.getQueryData<ReviewedHistory | null>(key);
      if (
        reviewed?.authority !== authority ||
        reviewed.history.revision !== observed
      )
        return;
      const direction = event.shiftKey ? "redo" : "undo";
      const entry = reviewed.history[direction][0];
      if (!entry) return;
      event.preventDefault();
      busy.current = true;
      void replaySceneEdit(
        projectId,
        { entry_id: entry.id, direction },
        {
          headers: {
            "If-Match": `"${reviewed.history.revision}"`,
            [SCENE_HISTORY_SESSION_HEADER]: initiatingSession,
          },
        },
      )
        .then((result) => {
          if (current() && result.status === 200)
            rememberProjectRevision(projectId, result.data.revision);
        })
        .catch((error: unknown) => {
          if (current() && error instanceof ApiError && error.status === 401)
            client.setQueryData(key, null);
        })
        .then(() => {
          if (!current()) return;
          return client.invalidateQueries({
            predicate: ({ queryKey }) =>
              typeof queryKey[0] === "string" &&
              (queryKey[0] === `/api/v1/projects/${projectId}` ||
                queryKey[0].startsWith(`/api/v1/projects/${projectId}/`)),
          });
        })
        .finally(() => {
          busy.current = false;
        });
    }
    window.addEventListener("pointerdown", pointerDown, pointerOptions);
    window.addEventListener("pointerup", pointerEnd, pointerOptions);
    window.addEventListener("pointercancel", pointerEnd, pointerOptions);
    window.addEventListener("blur", () => contacts.clear(), {
      signal: listeners.signal,
    });
    window.addEventListener("keydown", onKey, { signal: listeners.signal });
    return () => {
      mounted = false;
      listeners.abort();
    };
  }, [
    allowed,
    authority,
    client,
    editorSettingsAuth,
    enabled,
    projectId,
    sessionId,
    store,
  ]);
}
