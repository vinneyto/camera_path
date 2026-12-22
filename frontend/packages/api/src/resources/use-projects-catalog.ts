"use client";
import { useListProjects } from "../client/generated/client";
export function useProjectsCatalog(refreshOnMount = false) {
  const query = useListProjects(
    refreshOnMount
      ? { query: { staleTime: 0, refetchOnMount: "always" } }
      : undefined,
  );
  return {
    ...query,
    data: query.data?.status === 200 ? query.data : undefined,
    error:
      query.error instanceof Error
        ? query.error
        : query.error
          ? new Error(String(query.error))
          : null,
  };
}
