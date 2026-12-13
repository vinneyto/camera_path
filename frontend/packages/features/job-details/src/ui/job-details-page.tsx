"use client";
import { JobDeletionControl } from "./job-deletion-control";
import { JobScenePlacement } from "./job-scene-placement";

import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { useJobResource } from "@camera-path/api/resources";
import { useInferenceStatus } from "@camera-path/api/inference/use-inference-status";
import { inferenceJobLabel } from "@camera-path/types/inference-job-label";
import { Badge, Button } from "@camera-path/ui-kit";
import { JobResultCard } from "@camera-path/ui-kit/job-result-card";
import { JobSourceImage } from "./job-source-image";
import { JOB_TYPE_LABELS } from "@camera-path/types/job-types";
import { isPassJob } from "@camera-path/types/is-pass-job";
import { PassJobWorkspace } from "./pass-job-workspace";

export function JobDetailsPage() {
  const resource = useJobResource();
  const job = resource.data?.status === 200 ? resource.data.data : undefined;
  const { status: worker } = useInferenceStatus(
    job?.status === "queued" && !!job.inference_command,
  );
  if (isPassJob(job)) {
    return (
      <PassJobWorkspace
        job={job}
        refreshing={resource.isFetching}
        refreshError={resource.isError}
        onRefresh={() => void resource.refetch()}
      />
    );
  }

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 px-5 py-12">
      <Link
        className="w-fit text-xs text-muted-foreground hover:underline"
        href="/jobs"
      >
        ← Jobs
      </Link>
      {resource.isPending ? (
        <p className="text-xs text-muted-foreground" role="status">
          Loading job…
        </p>
      ) : !job ? (
        <div className="space-y-3">
          <h1 className="text-xl font-semibold">
            {resource.notFound ? "Job not found" : "Could not load this job"}
          </h1>
          {!resource.notFound && (
            <Button variant="outline" onClick={() => void resource.refetch()}>
              Try again
            </Button>
          )}
        </div>
      ) : (
        <>
          <header className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h1 className="break-words text-xl font-semibold tracking-tight">
                {job.name ?? "Job details"}
              </h1>
              <p className="mt-2 select-all break-all font-mono text-xs text-muted-foreground">
                {job.id}
              </p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <JobDeletionControl key={job.id} job={job} />
              <Button
                variant="outline"
                size="icon"
                aria-label="Refresh job"
                disabled={resource.isFetching}
                onClick={() => void resource.refetch()}
              >
                <RefreshCw className="size-3.5" aria-hidden />
              </Button>
            </div>
          </header>
          <div
            className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground"
            aria-live="polite"
          >
            <Badge>{inferenceJobLabel(job, worker)}</Badge>
            {job.completed_at ? (
              <time dateTime={job.completed_at}>
                {new Date(job.completed_at).toLocaleString()}
              </time>
            ) : (
              <span>
                {job.status === "draft"
                  ? "Not started."
                  : "Waiting for results."}
              </span>
            )}
          </div>
          {resource.isError && (
            <p className="text-xs text-destructive" role="alert">
              Could not refresh this job. Try again.
            </p>
          )}
          {job.type && (
            <p className="text-xs capitalize text-muted-foreground">
              {JOB_TYPE_LABELS[job.type] ?? job.type}
            </p>
          )}
          <JobScenePlacement job={job} />
          {job.input && (
            <details className="rounded-lg border p-4 text-xs">
              <summary className="cursor-pointer font-medium">
                Input parameters
              </summary>
              <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-words">
                {JSON.stringify(job.input, null, 2)}
              </pre>
            </details>
          )}
          {job.error && (
            <p role="alert" className="text-xs text-destructive">
              {job.error.message}
            </p>
          )}
          {typeof job.input?.image_asset_id === "string" && (
            <JobSourceImage
              asset={job.input_asset ?? null}
              active={job.status === "queued" || job.status === "running"}
            />
          )}
          <section className="space-y-3" aria-labelledby="job-assets-heading">
            <h2 id="job-assets-heading" className="text-sm font-medium">
              Assets ({job.assets.length})
            </h2>
            {job.assets.length ? (
              <ul className="space-y-2">
                {job.assets.map((asset) => (
                  <li key={asset.id}>
                    <JobResultCard asset={asset} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-lg border border-dashed p-8 text-center text-xs text-muted-foreground">
                {job.status === "succeeded"
                  ? "No assets remain for this job."
                  : job.status === "failed" || job.status === "cancelled"
                    ? "No results for this job."
                    : "Results will appear here when the job completes."}
              </p>
            )}
          </section>
        </>
      )}
    </main>
  );
}
