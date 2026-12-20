"use client";

import {
  getGetCommentThreadQueryOptions,
  getListCommentSceneCommitsQueryKey,
  getListCommentSceneCommitsQueryOptions,
  getListCommentPinsQueryOptions,
  getListSceneObjectsQueryKey,
  getListSceneObjectsQueryOptions,
  restoreCommentSceneCommit,
} from "@camera-path/api/client/generated/client";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import { useQueryClient } from "@tanstack/react-query";

export type CommentSceneRestoreReceipt = {
  id: string;
  reviewedEtag: string;
  response: Awaited<ReturnType<typeof restoreCommentSceneCommit>>;
};

export function useCommentSceneRestore(pinId: string) {
  const client = useQueryClient();
  const projectId = useProjectId();

  const projectFilters = [
    projectKeys.detail(projectId),
    projectKeys.list(),
  ].map((queryKey) => ({ queryKey, exact: true }));
  const snapshotFilters = [
    projectKeys.commentPins(projectId),
    projectKeys.commentThread(projectId, pinId),
    getListSceneObjectsQueryKey(projectId),
    getListCommentSceneCommitsQueryKey(projectId, pinId),
  ].map((queryKey) => ({ queryKey, exact: true }));

  async function refresh() {
    const filters = [...projectFilters, ...snapshotFilters];
    // Cancel older in-flight reads instead of joining a pre-restore snapshot.
    await Promise.all(filters.map((filter) => client.cancelQueries(filter)));
    await Promise.all(
      filters.map((filter) => client.invalidateQueries(filter)),
    );
  }

  async function reconcile({
    id,
    reviewedEtag,
    response,
  }: CommentSceneRestoreReceipt) {
    // Invalidation alone can resolve with cached data or swallow GET errors.
    // Fetch explicitly even when a query became disabled after the commit list shrank.
    await Promise.all(
      snapshotFilters.map((filter) => client.cancelQueries(filter)),
    );
    const fresh = { staleTime: 0, retry: false } as const;
    const [scene, thread, history, pins] = await Promise.allSettled([
      client.fetchQuery({
        ...getListSceneObjectsQueryOptions(projectId),
        ...fresh,
      }),
      client.fetchQuery({
        ...getGetCommentThreadQueryOptions(projectId, pinId),
        ...fresh,
        meta: { commentThreadProjectId: projectId },
      }),
      client.fetchQuery({
        ...getListCommentSceneCommitsQueryOptions(projectId, pinId),
        ...fresh,
      }),
      client.fetchQuery({
        ...getListCommentPinsQueryOptions(projectId),
        ...fresh,
      }),
    ]);
    if (
      scene.status !== "fulfilled" ||
      thread.status !== "fulfilled" ||
      history.status !== "fulfilled" ||
      pins.status !== "fulfilled" ||
      scene.value.status !== 200 ||
      thread.value.status !== 200 ||
      history.value.status !== 200 ||
      pins.value.status !== 200 ||
      response.status !== 200
    )
      return false;

    const tag = scene.value.headers.get("ETag");
    const revision = Number(/^"(\d+)"$/.exec(tag ?? "")?.[1]);
    const restoredRevision = Number(
      /^"(\d+)"$/.exec(response.headers.get("ETag") ?? "")?.[1],
    );
    const reviewedRevision = Number(/^"(\d+)"$/.exec(reviewedEtag)?.[1]);
    const commits = history.value.data;
    const discarded = response.data.discarded_commit_ids;
    if (
      !(revision >= restoredRevision && restoredRevision > reviewedRevision) ||
      revision < getLatestObservedProjectRevision(projectId) ||
      ![thread.value, history.value, pins.value].every(
        (read) => read.headers.get("ETag") === tag,
      ) ||
      thread.value.data.pin.id !== pinId ||
      !pins.value.data.some((pin) => pin.id === pinId) ||
      !commits.some((commit) => commit.id === id) ||
      (revision === restoredRevision && commits.at(-1)?.id !== id) ||
      commits.some((commit) => discarded.includes(commit.id))
    )
      return false;

    void Promise.all(
      projectFilters.map((filter) => client.invalidateQueries(filter)),
    );
    return true;
  }

  return {
    refresh,
    reconcile,
    restore: (id: string, reviewedEtag: string) =>
      restoreCommentSceneCommit(projectId, pinId, id, {
        headers: { "If-Match": reviewedEtag },
      }),
  };
}
