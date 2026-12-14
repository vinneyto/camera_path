"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getListSceneObjectsQueryKey } from "../client/generated/client";
import { API_URL } from "../config";
import { projectKeys } from "./project-keys";

export function useProjectUpdates(projectId: string, enabled: boolean) {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;

    const queries = [
      projectKeys.detail(projectId),
      getListSceneObjectsQueryKey(projectId),
      projectKeys.commentPins(projectId),
      projectKeys.anchors(projectId),
      projectKeys.scenePoints(projectId),
      projectKeys.segments(projectId),
      projectKeys.trajectory(projectId),
    ];
    let source: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let requestedRevision = -1;

    function refresh(event: Event) {
      if (!(event instanceof MessageEvent)) return;
      let revision: unknown;
      try {
        revision = JSON.parse(event.data)?.revision;
      } catch {
        return;
      }
      if (
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision <= requestedRevision
      ) {
        return;
      }

      // Compare with the live cache so reconnects and local edits can share the
      // same stream without making an extra request for a revision already loaded.
      // Receiver events advance the project revision too. Only an open editor
      // thread needs a live refresh; closed threads refetch when reopened.
      const affected = [
        ...queries,
        ...client
          .getQueryCache()
          .findAll({
            type: "active",
            predicate: ({ meta }) => meta?.commentThreadProjectId === projectId,
          })
          .map(({ queryKey }) => queryKey),
      ];
      const cachedRevisions = affected.flatMap((queryKey) => {
        const cached = client.getQueryData<{ headers?: Headers }>(queryKey);
        const etag = cached?.headers?.get("ETag");
        const value = etag && /^"(\d+)"$/.exec(etag)?.[1];
        return value ? [Number(value)] : [];
      });
      if (
        cachedRevisions.length > 0 &&
        cachedRevisions.every((cached) => cached >= revision)
      ) {
        return;
      }

      requestedRevision = revision;
      void Promise.allSettled(
        affected.map((queryKey) =>
          client.invalidateQueries({ queryKey }, { throwOnError: true }),
        ),
      ).then((results) => {
        if (
          revision === requestedRevision &&
          results.some(({ status }) => status === "rejected")
        ) {
          // A reconnect can retry a revision whose fetch failed.
          requestedRevision = -1;
        }
      });
    }

    function connect() {
      retry = undefined;
      source = new EventSource(
        `${API_URL}/api/v1/projects/${encodeURIComponent(projectId)}/events`,
      );
      source.addEventListener("project-revision", refresh);
      source.onerror = () => {
        // EventSource retries interruptions. HTTP errors such as a temporary
        // server limit can permanently close the stream.
        if (source.readyState === EventSource.CLOSED) {
          retry ??= setTimeout(connect, 5000);
        }
      };
    }

    connect();
    return () => {
      clearTimeout(retry);
      source.close();
    };
  }, [client, enabled, projectId]);
}
