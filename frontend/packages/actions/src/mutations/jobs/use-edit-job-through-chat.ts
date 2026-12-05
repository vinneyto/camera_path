"use client";

import {
  createJob,
  getGetJobChatQueryKey,
  getListJobsQueryKey,
  sendJobChatMessage,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useMutation, useQueryClient } from "@tanstack/react-query";

export function useEditJobThroughChat(onDraftCreated: (id: string) => void) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async ({
      jobId,
      message,
      messageId,
    }: {
      jobId: string | null;
      message: string;
      messageId: string;
    }) => {
      let id = jobId;
      if (!id) {
        const {
          data: job,
          status,
          headers,
        } = await createJob({
          definition: { schema_version: 1, passes: [] },
        });
        if (status !== 201 || !("definition" in job)) {
          throw new Error("Could not create a job draft.");
        }
        id = job.id;
        cache.setQueryData(getGetJobChatQueryKey(id), {
          data: { job, turns: [] },
          status: 200,
          headers,
        });
        onDraftCreated(id);
        void cache.invalidateQueries({ queryKey: getListJobsQueryKey() });
      }
      try {
        const response = await sendJobChatMessage(id, {
          id: messageId,
          message,
        });
        if (response.status !== 200)
          throw new Error("Could not edit the job draft.");
        return response;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          void cache.invalidateQueries({ queryKey: getGetJobChatQueryKey(id) });
        }
        throw error;
      }
    },
    onSuccess: async (response) => {
      const queryKey = getGetJobChatQueryKey(response.data.job.id);
      await cache.cancelQueries({ queryKey });
      cache.setQueryData(queryKey, response);
    },
  });
}
