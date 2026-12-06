"use client";

import { useCreateJobMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useJobsCatalog } from "@camera-path/api/resources";
import { useInferenceStatus } from "@camera-path/api/inference/use-inference-status";
import { Button } from "@camera-path/ui-kit";
import { NamedCreateForm } from "@camera-path/ui-kit/named-create-form";
import { useRouter } from "next/navigation";
import { JobListItem } from "./job-list-item";

export function JobsPage() {
  const { canEdit } = useAuth();
  const router = useRouter();
  const create = useCreateJobMutation();
  const jobs = useJobsCatalog();
  const entries = jobs.data?.data ?? [];
  const { status: worker } = useInferenceStatus(
    entries.some((job) => job.status === "queued" && job.inference_command),
  );

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 px-5 py-12">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Jobs</h1>
        <p className="mt-1 text-xs text-muted-foreground">
          Follow the status and results of your jobs.
        </p>
      </header>
      {canEdit && (
        <div className="space-y-2">
          <NamedCreateForm
            label="Job name"
            placeholder="New job name"
            submitLabel="Create job"
            maxLength={200}
            disabled={create.isPending}
            onCreate={async (name) => {
              try {
                const job = await create.mutateAsync({
                  name,
                  definition: { schema_version: 1, passes: [] },
                });
                router.push(`/jobs/${encodeURIComponent(job.id)}`);
                return true;
              } catch {
                return false;
              }
            }}
          />
          {create.isError && (
            <p role="alert" className="text-xs text-destructive">
              Could not create the job. Try again.
            </p>
          )}
        </div>
      )}
      {jobs.isPending ? (
        <p className="text-xs text-muted-foreground" role="status">
          Loading jobs…
        </p>
      ) : jobs.isError && !jobs.data ? (
        <div className="space-y-3">
          <p className="text-xs text-destructive" role="alert">
            Could not load jobs.
          </p>
          <Button variant="outline" onClick={() => void jobs.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {jobs.isError && (
            <p className="text-xs text-destructive" role="alert">
              Could not refresh jobs. Showing saved results.
            </p>
          )}
          {entries.length === 0 ? (
            <p className="rounded-lg border border-dashed p-10 text-center text-xs text-muted-foreground">
              No jobs yet.
            </p>
          ) : (
            <ul className="space-y-2" aria-label="Jobs">
              {entries.map((job) => (
                <li key={job.id}>
                  <JobListItem job={job} worker={worker} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </main>
  );
}
