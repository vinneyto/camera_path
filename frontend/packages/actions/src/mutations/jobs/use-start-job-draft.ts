"use client";

import {
  getGetJobChatQueryKey,
  getGetJobQueryKey,
  getListJobsQueryKey,
  startJob,
} from "@camera-path/api/client/generated/client";
import type { JobChat } from "@camera-path/types/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useStartJobDraft() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const response = await startJob(id);
      if (response.status !== 200) throw new Error("Could not start the job.");
      return response;
    },
    onSuccess: async (response) => {
      const id = response.data.id;
      const queryKey = getGetJobChatQueryKey(id);
      await cache.cancelQueries({ queryKey });
      cache.setQueryData<{ data: JobChat }>(queryKey, (previous) =>
        previous
          ? { ...previous, data: { ...previous.data, job: response.data } }
          : previous,
      );
      cache.setQueryData(getGetJobQueryKey(id), response);
      void cache.invalidateQueries({ queryKey: getListJobsQueryKey() });
    },
  });
}
