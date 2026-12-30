"use client";

import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import {
  getGetSceneHistoryQueryKey,
  getSceneHistory,
  replaySceneEdit,
} from "@camera-path/api/client/generated/client";
import {
  getLatestObservedProjectRevision,
  observeProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useEditorTool,
  useDesktopCommentSelection,
  useSceneReviewActive,
} from "@camera-path/store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";

export function useSceneHistoryShortcuts(projectId: string, active: boolean) {
  const { canEdit, userId } = useAuth();
  const client = useQueryClient();
  const mobile = useMobileScene();
  const allowed = useSceneWriteGuard();
  const { activeTool } = useEditorTool();
  const reviewing = useSceneReviewActive();
  const composing = useDesktopCommentSelection();
  const busy = useRef(false);
  const revision = useSyncExternalStore(
    (listener) => observeProjectRevision(projectId, listener),
    () => getLatestObservedProjectRevision(projectId),
    () => -1,
  );
  const enabled = active && canEdit && !!userId && !mobile;
  const history = useQuery({
    queryKey: [...getGetSceneHistoryQueryKey(projectId), userId, revision],
    queryFn: async ({ signal }) => {
      const result = await getSceneHistory(projectId, { signal });
      if (result.status !== 200)
        throw new Error("Scene history is unavailable");
      return result.data;
    },
    enabled,
  }).data;

  useEffect(() => {
    if (!enabled || reviewing || activeTool || composing || !history) return;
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
      const direction = event.shiftKey ? "redo" : "undo";
      const entry = history?.[direction][0];
      if (!entry || !allowed() || busy.current) return;
      event.preventDefault();
      busy.current = true;
      const refresh = () =>
        client.invalidateQueries({
          predicate: ({ queryKey }) =>
            typeof queryKey[0] === "string" &&
            (queryKey[0] === `/api/v1/projects/${projectId}` ||
              queryKey[0].startsWith(`/api/v1/projects/${projectId}/`)),
        });
      void replaySceneEdit(
        projectId,
        { entry_id: entry.id, direction },
        { headers: { "If-Match": `"${history!.revision}"` } },
      )
        .catch(() => undefined)
        .then(refresh)
        .finally(() => {
          busy.current = false;
        });
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    activeTool,
    allowed,
    client,
    composing,
    enabled,
    history,
    projectId,
    reviewing,
  ]);
}
