"use client";

import type { PassJob } from "@camera-path/types/api";
import {
  Badge,
  Button,
  DESKTOP_WORKSPACE_HEADER_HEIGHT,
} from "@camera-path/ui-kit";
import { JobPassList } from "@camera-path/ui-kit/job-pass-list";
import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { JobDeletionControl } from "./job-deletion-control";

export function PassJobWorkspace({
  job,
  refreshing,
  refreshError,
  onRefresh,
}: {
  job: PassJob;
  refreshing: boolean;
  refreshError: boolean;
  onRefresh: () => void;
}) {
  return (
    <main className="flex h-full min-h-0 min-w-0 flex-col overflow-y-auto">
      <section
        aria-label="Job plan"
        className="flex min-w-0 flex-col md:min-h-0 md:overflow-hidden"
      >
        <header
          className={`flex shrink-0 items-center gap-3 border-b px-3 py-2.5 md:px-4 md:py-0 ${DESKTOP_WORKSPACE_HEADER_HEIGHT}`}
        >
          <Link
            className="shrink-0 text-xs text-muted-foreground hover:underline"
            href="/jobs"
          >
            ← Jobs
          </Link>
          <h1
            className="min-w-0 flex-1 truncate text-sm font-semibold"
            title={job.name ?? undefined}
          >
            {job.name ?? "Job details"}
          </h1>
          <JobDeletionControl key={job.id} job={job} />
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label="Refresh job"
            disabled={refreshing}
            onClick={onRefresh}
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:overflow-y-auto">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Job plan</h2>
            <Badge>{job.status}</Badge>
          </div>
          {refreshError && (
            <p role="alert" className="text-xs text-destructive">
              Could not refresh this job. Try again.
            </p>
          )}
          {job.error &&
            !Object.values(job.execution.passes).some(
              (pass) => pass.error?.message === job.error?.message,
            ) && (
              <p role="alert" className="text-xs text-destructive">
                {job.error.message}
              </p>
            )}
          <JobPassList job={job} />
        </div>
      </section>
    </main>
  );
}
