import {
  getCommentThread,
  getListSceneObjectsQueryKey,
  getProject,
  getCompiledTrajectory,
  getLidarTimeline,
  listAnchors,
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
    includeTrajectory?: boolean;
    includeLidar?: boolean;
    includeAnchors?: boolean;
  },
) {
  const { signal, permission, includeAnchors } = options;
  const sceneKey = getListSceneObjectsQueryKey(projectId);
  const pinKey = projectKeys.commentPins(projectId);
  const detailKey = projectKeys.detail(projectId);
  const threadKey = projectKeys.commentThread(projectId, pinId);
  const keys = [sceneKey, pinKey, detailKey, threadKey];
  const trajectoryKey = projectKeys.trajectory(projectId);
  const lidarKey = projectKeys.lidar(projectId);
  if (options.includeTrajectory) keys.push(trajectoryKey);
  if (options.includeLidar) keys.push(lidarKey);
  const anchorKey = projectKeys.anchors(projectId);
  if (includeAnchors) keys.push(anchorKey);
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
  const [scene, pins, detail, thread, trajectory, lidar, anchors] =
    await Promise.all([
      listSceneObjects(projectId, { signal }),
      listCommentPins(projectId, { signal }),
      getProject(projectId, { signal }),
      getCommentThread(projectId, pinId, { signal }),
      options.includeTrajectory
        ? getCompiledTrajectory(projectId, { signal })
        : undefined,
      options.includeLidar
        ? getLidarTimeline(projectId, { signal })
        : undefined,
      includeAnchors ? listAnchors(projectId, { signal }) : undefined,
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
    detail.data.revision !== Number(revision) ||
    thread.data.pin.id !== pinId ||
    scene.data.some((object) => object.project_id !== projectId) ||
    (trajectory !== undefined &&
      (trajectory.status !== 200 ||
        trajectory.data.project_id !== projectId ||
        trajectory.data.revision !== Number(revision) ||
        trajectory.headers.get("ETag") !== etag)) ||
    (lidar !== undefined &&
      (lidar.status !== 200 || lidar.headers.get("ETag") !== etag)) ||
    (anchors &&
      (anchors.status !== 200 || anchors.headers.get("ETag") !== etag)) ||
    [pins, detail, thread].some(
      (response) => response.headers.get("ETag") !== etag,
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
    appearance: detail.data.viewport_appearance,
    pins: pins.data,
    ...(trajectory && { trajectory: trajectory.data }),
    ...(lidar && { lidar: lidar.data }),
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
      if (cachedThread?.meta?.commentThreadProjectId === projectId)
        client.setQueryData(threadKey, thread);
      assertPermission();
      client.setQueryData(pinKey, pins);
      if (trajectory) client.setQueryData(trajectoryKey, trajectory);
      if (lidar) client.setQueryData(lidarKey, lidar);
      assertPermission();
      if (anchors) client.setQueryData(anchorKey, anchors);
      assertPermission();
      const current = client.getQueryData<typeof scene>(sceneKey);
      const canonical =
        retainMountedScene && current?.headers.get("ETag") === etag
          ? current
          : client.setQueryData<typeof scene>(sceneKey, scene)!;
      return {
        etag,
        objects: canonical.data,
        appearance: detail.data.viewport_appearance,
      };
    },
  };
}
