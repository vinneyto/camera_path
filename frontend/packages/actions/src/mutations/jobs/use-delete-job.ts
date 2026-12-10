"use client";

import {
  deleteJob,
  getListJobsQueryKey,
} from "@camera-path/api/client/generated/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useDeleteJob(jobId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => deleteJob(jobId),
    onSuccess: () =>
      client.invalidateQueries({
        predicate: ({ queryKey: [path] }) =>
          typeof path === "string" &&
          (path === getListJobsQueryKey()[0] ||
            /^\/api\/v1\/projects\/[^/]+\/generation-jobs$/.test(path)),
        refetchType: "all",
      }),
  });
}
