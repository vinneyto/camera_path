"use client";

import { useQuery } from "@tanstack/react-query";
import { readVisibilityTrackCapability } from "./read-visibility-track-capability";

export const visibilityTrackCapabilityKey = [
  "visibility-track-capability",
] as const;

export function useVisibilityTrackCapability(enabled: boolean) {
  const capability = useQuery({
    queryKey: visibilityTrackCapabilityKey,
    queryFn: ({ signal }) => readVisibilityTrackCapability(signal),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  return {
    supported:
      enabled &&
      capability.isFetchedAfterMount &&
      capability.isSuccess &&
      capability.fetchStatus === "idle" &&
      capability.data === true,
    checking: capability.isFetching,
    check: () => void capability.refetch(),
  };
}
