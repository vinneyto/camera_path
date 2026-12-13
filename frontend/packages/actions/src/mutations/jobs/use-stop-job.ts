"use client";

import {
  getGetJobQueryKey,
  getListJobsQueryKey,
  stopJob,
} from "@camera-path/api/client/generated/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useStopJob(jobId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => stopJob(jobId),
    onSuccess: async (response) => {
      if (response.status === 200) {
        const queryKey = getGetJobQueryKey(jobId);
        await client.cancelQueries({ queryKey });
        client.setQueryData(queryKey, response);
        await client.invalidateQueries({ queryKey: getListJobsQueryKey() });
      }
    },
  });
}
