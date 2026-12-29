"use client";
import {
  useGetAimTimeline,
  useGetDepthOfFieldTimeline,
  useGetOrientationTimeline,
  useGetProject,
  useGetSpeedTimeline,
  useGetTrajectory,
  useListAnchors,
  useListChatMessages,
  useListScenePoints,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useLidarTimelineQuery } from "@camera-path/api/resources/use-lidar-timeline-query";
import type { Project } from "@camera-path/types/project";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

export function useProjectQuery(projectId: string) {
  const queryClient = useQueryClient();
  const metadata = useGetProject(projectId);
  const anchors = useListAnchors(projectId);
  const points = useListScenePoints(projectId);
  const trajectory = useGetTrajectory(projectId);
  const speed = useGetSpeedTimeline(projectId);
  const aim = useGetAimTimeline(projectId);
  const orientation = useGetOrientationTimeline(projectId);
  const depthOfField = useGetDepthOfFieldTimeline(projectId);
  const lidar = useLidarTimelineQuery(projectId, { establishWorkspace: true });
  const chat = useListChatMessages(projectId);
  const queries = [
    metadata,
    anchors,
    points,
    trajectory,
    speed,
    aim,
    orientation,
    depthOfField,
    lidar,
    chat,
  ];
  const revisionSignature = queries
    .map((query) => query.data?.headers.get("ETag") ?? "")
    .join(":");
  useEffect(() => {
    const revisions = revisionSignature
      .split(":")
      .map((etag) => (etag ? Number(etag.replaceAll('"', "")) : NaN));
    const latest = Math.max(...revisions.filter(Number.isFinite));
    if (!Number.isFinite(latest)) return;
    rememberProjectRevision(projectId, latest);
    const keys = [
      projectKeys.detail(projectId),
      projectKeys.anchors(projectId),
      projectKeys.scenePoints(projectId),
      projectKeys.segments(projectId),
      projectKeys.speed(projectId),
      projectKeys.aim(projectId),
      projectKeys.orientation(projectId),
      projectKeys.depthOfField(projectId),
      projectKeys.lidar(projectId),
      projectKeys.chat(projectId),
    ];
    revisions.forEach((revision, index) => {
      if (Number.isFinite(revision) && revision < latest) {
        void queryClient.invalidateQueries({ queryKey: keys[index] });
      }
    });
  }, [revisionSignature, projectId, queryClient]);
  const pending = queries.some((query) => query.isPending);
  // An isolated LiDAR outage must not tear down the established workspace or
  // its revision stream. The displayed timeline still requires a matching ETag.
  const lidarUnavailable =
    lidar.readableInScope &&
    lidar.isRefetchError &&
    lidar.error instanceof ApiError &&
    lidar.error.status === 503 &&
    lidar.data.status === 200 &&
    metadata.data?.status === 200 &&
    metadata.data.data.id === projectId;
  const error =
    queries.find((query) => query !== lidar && query.error)?.error ??
    lidar.denied ??
    (lidarUnavailable ? null : lidar.error);
  const isPending = pending || (!error && lidar.isConfirmingWorkspaceRead);
  const data =
    !isPending && !error
      ? (() => {
          const project = metadata.data!.data as {
            id: string;
            name: string;
            revision: number;
          };
          rememberProjectRevision(projectId, project.revision);
          // Pydantic serializes defaults and ids on every read. The Project shape here is
          // an editor view composed from generated resource responses, never an API payload.
          const byId = (items: Array<{ id?: string }>) =>
            Object.fromEntries(items.map((item) => [item.id!, item]));
          return {
            ...project,
            anchors: byId(anchors.data!.data as Array<{ id?: string }>),
            scene_points: byId(points.data!.data as Array<{ id?: string }>),
            segments:
              (trajectory.data!.data as { segments?: unknown[] }).segments ??
              [],
            motion_profile: speed.data!.data,
            camera_track: {
              default_aim: (
                aim.data!.data as import("@camera-path/types/api").AimTimeline
              ).default_aim,
              keyframes:
                (aim.data!.data as import("@camera-path/types/api").AimTimeline)
                  .keyframes ?? {},
              world_up: (
                aim.data!.data as import("@camera-path/types/api").AimTimeline
              ).world_up ?? [0, 1, 0],
              default_orientation: (
                orientation.data!
                  .data as import("@camera-path/types/api").OrientationTimeline
              ).default_orientation,
              orientation_keyframes:
                (
                  orientation.data!
                    .data as import("@camera-path/types/api").OrientationTimeline
                ).keyframes ?? {},
              depth_of_field_keyframes:
                (
                  depthOfField.data!
                    .data as import("@camera-path/types/api").DepthOfFieldTimeline
                ).keyframes ?? {},
              lidar_keyframe:
                (!lidarUnavailable && lidar.data?.status === 200
                  ? lidar.data.data.lidar_keyframe
                  : null) ?? null,
            },
            chat_history: chat.data!.data,
          } as Project;
        })()
      : undefined;
  return { data, isPending, error, lidarUnavailable };
}
