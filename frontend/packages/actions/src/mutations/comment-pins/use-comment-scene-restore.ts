"use client";

import {
  getListCommentSceneCommitsQueryKey,
  getListSceneObjectsQueryKey,
  restoreCommentSceneCommit,
} from "@camera-path/api/client/generated/client";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import { useQueryClient } from "@tanstack/react-query";

export function useCommentSceneRestore(pinId: string) {
  const client = useQueryClient();
  const projectId = useProjectId();

  async function refresh() {
    const filters = [
      projectKeys.detail(projectId),
      projectKeys.list(),
      projectKeys.commentPins(projectId),
      projectKeys.commentThread(projectId, pinId),
      getListSceneObjectsQueryKey(projectId),
      getListCommentSceneCommitsQueryKey(projectId, pinId),
    ].map((queryKey) => ({ queryKey, exact: true }));
    // Cancel older in-flight reads instead of joining a pre-restore snapshot.
    await Promise.all(filters.map((filter) => client.cancelQueries(filter)));
    await Promise.all(
      filters.map((filter) => client.invalidateQueries(filter)),
    );
  }

  return {
    refresh,
    restore: (id: string, reviewedEtag: string) =>
      restoreCommentSceneCommit(projectId, pinId, id, {
        headers: { "If-Match": reviewedEtag },
      }),
  };
}
