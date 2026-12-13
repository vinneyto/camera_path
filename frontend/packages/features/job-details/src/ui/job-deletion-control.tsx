"use client";

import { useDeleteJob } from "@camera-path/actions/mutations/jobs/use-delete-job";
import { useStopJob } from "@camera-path/actions/mutations/jobs/use-stop-job";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import type { Job, PassJob } from "@camera-path/types/api";
import { isPassJob } from "@camera-path/types/is-pass-job";
import { Button, ConfirmationDialog } from "@camera-path/ui-kit";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

export function JobDeletionControl({ job }: { job: Job | PassJob }) {
  const router = useRouter();
  const { canEdit } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const deletion = useDeleteJob(job.id);
  const stop = useStopJob(job.id);

  if (!canEdit) return null;

  const active = job.status === "queued" || job.status === "running";
  if (active || job.status === "stopping") {
    return (
      <div className="shrink-0 text-xs">
        {active && isPassJob(job) ? (
          <Button
            size="sm"
            variant="outline"
            disabled={stop.isPending}
            onClick={() => stop.mutate()}
          >
            {stop.isPending ? "Stopping…" : "Stop job"}
          </Button>
        ) : (
          <span className="text-muted-foreground">
            {active
              ? "Job must stop before deletion."
              : "Waiting for job to stop…"}
          </span>
        )}
        {stop.isError && (
          <p role="alert">Could not stop this job. Refresh and try again.</p>
        )}
      </div>
    );
  }

  const mustStop =
    deletion.error instanceof ApiError &&
    deletion.error.payload?.code === "job_must_be_stopped";
  return (
    <>
      <Button
        ref={deleteButton}
        size="sm"
        variant="outline"
        className="shrink-0 text-destructive"
        onClick={() => {
          deletion.reset();
          setConfirming(true);
        }}
      >
        Delete job
      </Button>
      <ConfirmationDialog
        open={confirming}
        onOpenChange={setConfirming}
        returnFocusRef={deleteButton}
        title="Delete this job?"
        description="The job and its history will be deleted. Published Library assets and scene objects will stay."
        confirmLabel="Delete job"
        pending={deletion.isPending || deletion.isSuccess}
        error={
          mustStop
            ? "Stop the job before deleting it. Close this dialog and refresh the job."
            : deletion.isError
              ? "Could not delete this job. Try again."
              : undefined
        }
        onConfirm={() =>
          deletion.mutate(undefined, {
            onSuccess: () => router.replace("/jobs"),
          })
        }
      />
    </>
  );
}
