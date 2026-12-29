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

    // These public viewport lists each track their own observed revision.
    const viewportLists = [
      projectKeys.commentPins(projectId),
      projectKeys.distanceMeasurements(projectId),
      projectKeys.areaMeasurements(projectId),
      projectKeys.sceneTextLabels(projectId),
    ];
    const sceneQueries = [
      projectKeys.detail(projectId),
      getListSceneObjectsQueryKey(projectId),
      projectKeys.anchors(projectId),
      projectKeys.scenePoints(projectId),
      projectKeys.segments(projectId),
      projectKeys.trajectory(projectId),
    ];
    const lidarQuery = projectKeys.lidar(projectId);
    let source: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let requestedRevision = -1;
    let disposed = false;
    let retryRevision = false;
    let lidarAttemptedRevision = -1;

    function cachedRevision(queryKey: QueryKey) {
      const cached = client.getQueryData<{ headers?: Headers }>(queryKey);
      const etag = cached?.headers?.get("ETag");
      const value = etag && /^"(\d+)"$/.exec(etag)?.[1];
      return value ? Number(value) : -1;
    }

    async function catchUpQuery(queryKey: QueryKey, revision: number) {
      const exact = { queryKey, exact: true } as const;
      const options = { throwOnError: true } as const;
      const active = { ...exact, type: "active" } as const;
      const inactive = { ...exact, type: "inactive" } as const;
      function isBehind() {
        return (
          !disposed &&
          revision === requestedRevision &&
          cachedRevision(queryKey) < revision
        );
      }

      // Inactive queries won't refetch now. Cancel any older read that could
      // otherwise clear the invalidation before the resource is shown again.
      void client.cancelQueries(inactive);
      await client.invalidateQueries(exact, options);
      // An uncached GET already in flight is joined, not restarted. Its
      // snapshot may predate the event, so check the returned ETag and make
      // at most one targeted follow-up for this event.
      if (isBehind() && client.getQueryCache().find(active)) {
        await client.refetchQueries(active, {
          ...options,
          cancelRefetch: false,
        });
      }
      if (!isBehind()) return true;
      const hidden = client.getQueryCache().find(inactive);
      if (hidden && !hidden.state.isInvalidated) {
        // The viewport may have stopped observing it during the read above.
        // Leave it stale for reactivation rather than fetching it while hidden.
        await client.invalidateQueries({ ...inactive, refetchType: "none" });
      }
      return client.getQueryCache().find(active) === undefined;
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
        revision < requestedRevision
      ) {
        return;
      }
      // Playback requires LiDAR's own matching response, even if the scene is
      // already current. Try this revision once per connection, not on duplicates
      // after a failed/stale follow-up.
      const refreshLidar =
        lidarAttemptedRevision < revision &&
        cachedRevision(lidarQuery) < revision;
      if (revision === requestedRevision && !retryRevision && !refreshLidar)
        return;
      if (refreshLidar) lidarAttemptedRevision = revision;

      // Compare with the live cache so reconnects and local edits can share the
      // same stream without making an extra request for a revision already loaded.
      // Replies from other editors advance the project revision. Refresh only
      // open threads; closed threads refetch when reopened.
      requestedRevision = revision;
      rememberAnnouncedProjectRevision(projectId, revision);
      retryRevision = false;
      const cachedRevisions = sceneQueries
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
        ...(refreshScene ? sceneQueries : []).map((queryKey) =>
          client.invalidateQueries({ queryKey }, { throwOnError: true }),
        ),
        ...(refreshLidar ? [catchUpQuery(lidarQuery, revision)] : []),
        ...viewportLists
          .filter((queryKey) => cachedRevision(queryKey) < revision)
          .map((queryKey) => catchUpQuery(queryKey, revision)),
        ...activeThreads
          .filter(({ queryKey }) => cachedRevision(queryKey) < revision)
          .map(({ queryKey }) => catchUpQuery(queryKey, revision)),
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

    function reopened() {
      lidarAttemptedRevision = -1;
    }

    function connect() {
      if (disposed) return;
      retry = undefined;
      source?.removeEventListener("project-revision", refresh);
      source?.removeEventListener("open", reopened);
      const stream = new EventSource(
        `${API_URL}/api/v1/projects/${encodeURIComponent(projectId)}/events`,
      );
      source = stream;
      stream.addEventListener("project-revision", refresh);
      stream.addEventListener("open", reopened);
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
      source.removeEventListener("open", reopened);
      source.close();
    };
  }, [client, enabled, projectId]);
}
