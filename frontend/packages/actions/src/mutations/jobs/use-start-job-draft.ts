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
      const chatKey = getGetJobChatQueryKey(id);
      const jobKey = getGetJobQueryKey(id);
      await Promise.all([
        cache.cancelQueries({ queryKey: chatKey }),
        cache.cancelQueries({ queryKey: jobKey }),
      ]);
      cache.setQueryData<{ data: JobChat }>(chatKey, (previous) =>
        previous
          ? { ...previous, data: { ...previous.data, job: response.data } }
          : previous,
      );
      cache.setQueryData(jobKey, response);
      void cache.invalidateQueries({ queryKey: getListJobsQueryKey() });
    },
  });
}
