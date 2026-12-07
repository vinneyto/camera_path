"use client";

import { useEffect } from "react";
import { API_URL } from "@camera-path/api/config";
import { useJobId } from "@camera-path/store";
import type { JobStatus } from "@camera-path/types/api";
import { isPassJob } from "@camera-path/types/is-pass-job";
import { useGetJob } from "../client/generated/client";
import { ApiError } from "../client/orval-fetch";
import { JOBS_POLL_INTERVAL_MS } from "../constants";

const ACTIVE_PASS_JOB_STATUSES = new Set<JobStatus>([
  "queued",
  "running",
  "stopping",
]);

export function useJobResource(id?: string, { live = true } = {}) {
  const jobId = useJobId(id);
  const query = useGetJob(jobId, {
    query: {
      retry: (attempt, error) =>
        !(error instanceof ApiError && [404, 422].includes(error.status)) &&
        attempt < 2,
      refetchInterval: ({ state: { data } }) =>
        live &&
        data?.status === 200 &&
        isPassJob(data.data) &&
        ACTIVE_PASS_JOB_STATUSES.has(data.data.status)
          ? JOBS_POLL_INTERVAL_MS
          : false,
    },
  });
  const job = query.data?.status === 200 ? query.data.data : undefined;
  const active =
    live &&
    job &&
    !isPassJob(job) &&
    (job.status === "queued" || job.status === "running");
  const { refetch } = query;

  useEffect(() => {
    if (!active || typeof EventSource === "undefined") return;
    const source = new EventSource(
      `${API_URL}/api/v1/jobs/${encodeURIComponent(jobId)}/events`,
    );
    const refresh = () => void refetch();
    source.addEventListener("job-status", refresh);
    source.onerror = refresh;
    return () => source.close();
  }, [active, jobId, refetch]);

  return {
    ...query,
    notFound: query.error instanceof ApiError && query.error.status === 404,
  };
}
