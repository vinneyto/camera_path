"use client";

import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect } from "react";
import { getListSceneObjectsQueryKey } from "../client/generated/client";
import { rememberAnnouncedProjectRevision } from "../client/orval-fetch";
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
    let disposed = false;
    let retryRevision = false;

    function cachedRevision(queryKey: QueryKey) {
      const cached = client.getQueryData<{ headers?: Headers }>(queryKey);
      const etag = cached?.headers?.get("ETag");
      const value = etag && /^"(\d+)"$/.exec(etag)?.[1];
      return value ? Number(value) : -1;
    }

    async function refreshThread(queryKey: QueryKey, revision: number) {
      const exact = { queryKey, exact: true } as const;
      const options = { throwOnError: true } as const;
      const active = { ...exact, type: "active" } as const;
      function shouldRefresh() {
        return (
          !disposed &&
          revision === requestedRevision &&
          cachedRevision(queryKey) < revision &&
          client.getQueryCache().find(active) !== undefined
        );
      }

      await client.invalidateQueries(exact, options);
      // An uncached GET already in flight is joined, not restarted. Its
      // snapshot may predate the event, so check the returned ETag and make
      // at most one targeted follow-up for this event.
      if (shouldRefresh()) {
        await client.refetchQueries(active, {
          ...options,
          cancelRefetch: false,
        });
      }
      return !shouldRefresh();
    }

    function refresh(event: Event) {
      if (
        disposed ||
        event.currentTarget !== source ||
        !(event instanceof MessageEvent)
      )
        return;
      let revision: unknown;
      try {
        revision = JSON.parse(event.data)?.revision;
      } catch {
        return;
      }
      if (
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < requestedRevision ||
        (revision === requestedRevision && !retryRevision)
      ) {
        return;
      }

      // Compare with the live cache so reconnects and local edits can share the
      // same stream without making an extra request for a revision already loaded.
      // Replies from other editors advance the project revision. Refresh only
      // open editor threads; closed threads refetch when reopened.
      requestedRevision = revision;
      rememberAnnouncedProjectRevision(projectId, revision);
      retryRevision = false;
      const cachedRevisions = queries
        .map(cachedRevision)
        .filter((value) => value >= 0);
      const refreshScene =
        cachedRevisions.length === 0 ||
        cachedRevisions.some((cached) => cached < revision);
      const activeThreads = client.getQueryCache().findAll({
        type: "active",
        predicate: ({ meta }) => meta?.commentThreadProjectId === projectId,
      });
      void Promise.allSettled([
        ...(refreshScene ? queries : []).map((queryKey) =>
          client.invalidateQueries({ queryKey }, { throwOnError: true }),
        ),
        ...activeThreads
          .filter(({ queryKey }) => cachedRevision(queryKey) < revision)
          .map(({ queryKey }) => refreshThread(queryKey, revision)),
      ]).then((results) => {
        if (
          !disposed &&
          revision === requestedRevision &&
          results.some(
            (result) => result.status === "rejected" || result.value === false,
          )
        ) {
          // A reconnect can retry a revision that did not finish loading.
          retryRevision = true;
        }
      });
    }

    function connect() {
      if (disposed) return;
      retry = undefined;
      source?.removeEventListener("project-revision", refresh);
      const stream = new EventSource(
        `${API_URL}/api/v1/projects/${encodeURIComponent(projectId)}/events`,
      );
      source = stream;
      stream.addEventListener("project-revision", refresh);
      stream.onerror = () => {
        // EventSource retries interruptions. HTTP errors such as a temporary
        // server limit can permanently close the stream.
        if (
          !disposed &&
          source === stream &&
          stream.readyState === EventSource.CLOSED
        ) {
          retry ??= setTimeout(connect, 5000);
        }
      };
    }

    connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      source.removeEventListener("project-revision", refresh);
      source.close();
    };
  }, [client, enabled, projectId]);
}
