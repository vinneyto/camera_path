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
  options: {
    signal?: AbortSignal;
    permission: () => boolean;
    readThread?: boolean;
  },
) {
  const { signal, permission } = options;
  const sceneKey = getListSceneObjectsQueryKey(projectId);
  const pinKey = projectKeys.commentPins(projectId);
  const detailKey = projectKeys.detail(projectId);
  const threadKey = projectKeys.commentThread(projectId, pinId);
  // Version reviews do not need to publish dialogue. Tool activity can change
  // at the same ETag; never race its event-triggered read with a preview read.
  const keys = [
    sceneKey,
    pinKey,
    detailKey,
    ...(options.readThread === false ? [] : [threadKey]),
  ];
  const cancel = () =>
    Promise.all(
      keys.map((queryKey) => client.cancelQueries({ queryKey, exact: true })),
    );
  function assertPermission() {
    signal?.throwIfAborted();
    if (!permission()) throw new Error("The editor session changed.");
  }
  assertPermission();
  await cancel();
  assertPermission();
  const [scene, pins, detail, thread] = await Promise.all([
    listSceneObjects(projectId, { signal }),
    listCommentPins(projectId, { signal }),
    getProject(projectId, { signal }),
    options.readThread === false
      ? undefined
      : getCommentThread(projectId, pinId, { signal }),
  ]);
  const etag = scene.headers.get("ETag");
  const revision = etag && /^"(\d+)"$/.exec(etag)?.[1];
  if (
    scene.status !== 200 ||
    pins.status !== 200 ||
    detail.status !== 200 ||
    (thread && thread.status !== 200) ||
    !etag ||
    !revision ||
    !Number.isSafeInteger(Number(revision)) ||
    detail.data.id !== projectId ||
    (thread && thread.data.pin.id !== pinId) ||
    scene.data.some((object) => object.project_id !== projectId) ||
    [pins, detail, thread].some(
      (response) => response && response.headers.get("ETag") !== etag,
    )
  )
    throw new Error(
      "Could not read one consistent scene and comment revision.",
    );

  function assertCurrent() {
    assertPermission();
    if (Number(revision) < getLatestObservedProjectRevision(projectId))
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
      assertCurrent();
      await cancel();
      assertCurrent();
      client.setQueryData(detailKey, detail);
      // Do not seed an untracked private cache entry (e.g. the applied pin
      // was closed during sign-in). AuthProvider evicts tracked threads.
      assertPermission();
      const cachedThread = client
        .getQueryCache()
        .find({ queryKey: threadKey, exact: true });
      if (thread && cachedThread?.meta?.commentThreadProjectId === projectId)
        client.setQueryData(threadKey, thread);
      assertPermission();
      client.setQueryData(pinKey, pins);
      assertPermission();
      const current = client.getQueryData<typeof scene>(sceneKey);
      const canonical =
        retainMountedScene && current?.headers.get("ETag") === etag
          ? current
          : client.setQueryData<typeof scene>(sceneKey, scene)!;
      return { etag, objects: canonical.data };
    },
  };
}
