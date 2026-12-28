"use client";

import { useQuery } from "@tanstack/react-query";
import { readProjectTimelineCapability } from "./read-project-timeline-capability";

export const projectTimelineCapabilityKey = [
  "project-timeline-capability",
] as const;

export function useProjectTimelineCapability(enabled: boolean) {
  const result = useQuery({
    queryKey: projectTimelineCapabilityKey,
    queryFn: ({ signal }) => readProjectTimelineCapability(signal),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  return Boolean(
    enabled && result.isFetchedAfterMount && result.isSuccess && result.data,
  );
}
