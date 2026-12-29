"use client";
import { useProjectId } from "@camera-path/store";
import { useLidarTimelineQuery } from "./use-lidar-timeline-query";
export function useLidarTimelineResource(id?: string) {
  const projectId = useProjectId(id);
  const query = useLidarTimelineQuery(projectId);
  const error = query.denied ?? query.error;
  return {
    ...query,
    projectId,
    data: !query.denied && query.data?.status === 200 ? query.data : undefined,
    error,
  };
}
