"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import {
  useJobResource,
  useProjectGenerationJobs,
} from "@camera-path/api/resources";
import { isPassJob } from "@camera-path/types/is-pass-job";
import { JobPassList } from "@camera-path/ui-kit/job-pass-list";
import Link from "next/link";
import { useState } from "react";

export function ProjectJobs() {
  return useAuth().canEdit ? <ProjectJobsPanel /> : null;
}

function ProjectJobsPanel() {
  const { data, isError } = useProjectGenerationJobs();
  const [selectedId, setSelectedId] = useState("");
  const jobs =
    data?.status === 200 ? data.data.filter((job) => job.pass_based) : [];
  const jobId = jobs.find(({ id }) => id === selectedId)?.id ?? jobs[0]?.id;
  if (!jobId && !isError) return null;

  return (
    <details className="text-xs">
      <summary className="cursor-pointer rounded px-1 py-1">Jobs</summary>
      <div className="absolute right-2 top-full z-10 mt-1 max-h-[65vh] w-[min(22rem,calc(100vw-1rem))] space-y-2 overflow-y-auto rounded-md border bg-background p-3 shadow-lg">
        {isError && <p role="alert">Could not refresh the project jobs.</p>}
        {jobId && (
          <>
            <select
              aria-label="Project job"
              className="w-full rounded border bg-background p-1.5"
              value={jobId}
              onChange={(event) => setSelectedId(event.currentTarget.value)}
            >
              {jobs.map((job) => (
                <option value={job.id} key={job.id}>
                  {job.name ?? "Untitled job"} · {job.status}
                </option>
              ))}
            </select>
            <ProjectJobDetails key={jobId} jobId={jobId} />
          </>
        )}
      </div>
    </details>
  );
}

function ProjectJobDetails({ jobId }: { jobId: string }) {
  const { data, isError } = useJobResource(jobId);
  const job = data?.status === 200 ? data.data : undefined;
  return (
    <>
      <Link className="underline" href={`/jobs/${encodeURIComponent(jobId)}`}>
        Open job
      </Link>
      {isError && <p role="alert">Could not refresh this job.</p>}
      {isPassJob(job) && (
        <>
          <p role="status">{job.status}</p>
          {job.error &&
            !Object.values(job.execution.passes).some(
              (pass) => pass.error?.message === job.error?.message,
            ) && <p role="alert">{job.error.message}</p>}
          <JobPassList job={job} size="compact" />
        </>
      )}
    </>
  );
}
