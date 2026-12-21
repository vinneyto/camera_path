import {
  getCommentThread,
  getListSceneObjectsQueryKey,
  getProject,
  listCommentPins,
  listSceneObjects,
} from "../client/generated/client";
import { getLatestObservedProjectRevision } from "../client/orval-fetch";
import { projectKeys } from "../project/project-keys";
import type { QueryClient } from "@tanstack/react-query";

export async function readSceneReviewCanonical(
  client: QueryClient,
  projectId: string,
  pinId: string,
  options: { signal?: AbortSignal; permission: () => boolean },
) {
  const { signal, permission } = options;
  const sceneKey = getListSceneObjectsQueryKey(projectId);
  const pinKey = projectKeys.commentPins(projectId);
  const detailKey = projectKeys.detail(projectId);
  const threadKey = projectKeys.commentThread(projectId, pinId);
  const keys = [sceneKey, pinKey, detailKey, threadKey];
  const cancel = () =>
    Promise.all(
      keys.map((queryKey) => client.cancelQueries({ queryKey, exact: true })),
    );
  await cancel();
  signal?.throwIfAborted();
  const [scene, pins, detail, thread] = await Promise.all([
    listSceneObjects(projectId, { signal }),
    listCommentPins(projectId, { signal }),
    getProject(projectId, { signal }),
    getCommentThread(projectId, pinId, { signal }),
  ]);
  const etag = scene.headers.get("ETag");
  const revision = etag && /^"(\d+)"$/.exec(etag)?.[1];
  if (
    scene.status !== 200 ||
    pins.status !== 200 ||
    detail.status !== 200 ||
    thread.status !== 200 ||
    !etag ||
    !revision ||
    !Number.isSafeInteger(Number(revision)) ||
    detail.data.id !== projectId ||
    thread.data.pin.id !== pinId ||
    scene.data.some((object) => object.project_id !== projectId) ||
    [pins, detail, thread].some(
      (response) => response.headers.get("ETag") !== etag,
    )
  )
    throw new Error(
      "Could not read one consistent scene and comment revision.",
    );

  function assertCurrent() {
    signal?.throwIfAborted();
    if (
      !permission() ||
      Number(revision) < getLatestObservedProjectRevision(projectId)
    )
      throw new Error("The project changed. Start a fresh review.");
  }
  assertCurrent();

  return {
    etag,
    revision: Number(revision),
    objects: scene.data,
    pins: pins.data,
    async publish({ retainMountedScene = false } = {}) {
      // A stream may have started newer queries while these no-store reads ran.
      // Never let an earlier in-flight request overwrite this verified set.
      await cancel();
      assertCurrent();
      client.setQueryData(detailKey, detail);
      client.setQueryData(threadKey, thread);
      client.setQueryData(pinKey, pins);
      const current = client.getQueryData<typeof scene>(sceneKey);
      const canonical =
        retainMountedScene && current?.headers.get("ETag") === etag
          ? current
          : client.setQueryData<typeof scene>(sceneKey, scene)!;
      return { etag, objects: canonical.data };
    },
  };
}
