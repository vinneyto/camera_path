"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getListSceneObjectsQueryKey } from "../client/generated/client";
import { API_URL } from "../config";
import { invalidateProjectResource } from "./invalidate-project-resource";

export function useProjectUpdates(projectId: string, enabled: boolean) {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;

    let source: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;

    // The initial event also covers updates missed while disconnected.
    const refresh = () => {
      void invalidateProjectResource(client, projectId, "all");
      void client.invalidateQueries({
        queryKey: getListSceneObjectsQueryKey(projectId),
      });
    };

    function connect() {
      source = new EventSource(
        `${API_URL}/api/v1/projects/${encodeURIComponent(projectId)}/events`,
      );
      source.addEventListener("project-revision", refresh);
      source.onerror = () => {
        // EventSource retries interrupted streams. HTTP errors such as a
        // temporary server limit can close the stream permanently.
        if (source.readyState === EventSource.CLOSED)
          retry = setTimeout(connect, 5000);
      };
    }

    connect();
    return () => {
      clearTimeout(retry);
      source.close();
    };
  }, [client, enabled, projectId]);
}
