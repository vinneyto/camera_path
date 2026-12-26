"use client";

import { useProjectId } from "@camera-path/store";
import { useQueryClient, type QueryFilters } from "@tanstack/react-query";
import { useEffect } from "react";
import { useAuth } from "../identity/auth-provider";
import { projectKeys } from "../project/project-keys";
import { subscribeToCommentEvents } from "./subscribe-to-comment-events";

/** Mount once at the workspace, outside its desktop and mobile comment surfaces. */
export function useCommentUpdates(
  loadedProjectId: string | undefined,
  enabledOrigin: string | null,
) {
  const projectId = useProjectId();
  const { canEdit, userId } = useAuth();
  const client = useQueryClient();

  useEffect(() => {
    if (
      !canEdit ||
      !userId ||
      loadedProjectId !== projectId ||
      !enabledOrigin ||
      typeof WebSocket === "undefined"
    )
      return;
    const { origin, protocol } = window.location;
    if (
      origin !== enabledOrigin ||
      (protocol !== "https:" && protocol !== "http:")
    )
      return;

    const url = new URL(
      `/api/v1/projects/${encodeURIComponent(projectId)}/comment-events`,
      origin,
    );
    // The browser supplies its same-origin HttpOnly session cookie.
    url.protocol = protocol === "https:" ? "wss:" : "ws:";

    let disposed = false;
    const pins = { queryKey: projectKeys.commentPins(projectId), exact: true };

    async function refresh(filters: QueryFilters) {
      // React Query otherwise joins an uncached GET already in flight. Its
      // snapshot may predate the committed event (or the reconnect).
      await client.cancelQueries(filters);
      if (!disposed)
        await client.invalidateQueries({ ...filters, refetchType: "active" });
    }

    const unsubscribe = subscribeToCommentEvents(url.href, {
      onOpen: () => {
        // There is no replay cursor. Reread REST on initial open and reconnect;
        // inactive threads stay stale and will be read when reopened.
        void refresh(pins);
        void refresh({
          predicate: ({ meta }) => meta?.commentThreadProjectId === projectId,
        });
      },
      onEvent: (event) => {
        if (event.project_id !== projectId) return;
        // A message may affect the public pin projection or status. Do not
        // append even on create: a writer echo can race the REST receipt.
        void refresh(pins);
        const threadKey = projectKeys.commentThread(
          projectId,
          event.comment_id,
        );
        void refresh({
          predicate: ({ meta, queryKey }) =>
            queryKey[0] === threadKey[0] ||
            (meta?.commentThreadProjectId === projectId &&
              meta?.commentProposalPinId === event.comment_id),
        });
      },
    });

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [canEdit, client, enabledOrigin, loadedProjectId, projectId, userId]);
}
