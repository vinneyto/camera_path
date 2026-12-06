"use client";

import {
  getGetJobChatQueryKey,
  getGetJobQueryKey,
  sendJobChatMessage,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useEditJobThroughChat() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async ({
      jobId,
      message,
      messageId,
    }: {
      jobId: string;
      message: string;
      messageId: string;
    }) => {
      try {
        const response = await sendJobChatMessage(jobId, {
          id: messageId,
          message,
        });
        if (response.status !== 200)
          throw new Error("Could not edit the job draft.");
        return response;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          void cache.invalidateQueries({
            queryKey: getGetJobChatQueryKey(jobId),
          });
          void cache.invalidateQueries({ queryKey: getGetJobQueryKey(jobId) });
        }
        throw error;
      }
    },
    onSuccess: async (response) => {
      const job = response.data.job;
      const chatKey = getGetJobChatQueryKey(job.id);
      const jobKey = getGetJobQueryKey(job.id);
      await Promise.all([
        cache.cancelQueries({ queryKey: chatKey }),
        cache.cancelQueries({ queryKey: jobKey }),
      ]);
      cache.setQueryData(chatKey, response);
      cache.setQueryData(jobKey, { ...response, data: job });
    },
  });
}
