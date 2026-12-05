"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import Link from "next/link";
import { Suspense } from "react";
import { JobDraftWorkspace } from "./job-draft-workspace";

export function JobCreatePage() {
  const { canEdit, loading } = useAuth();
  return (
    <main className="mx-auto flex min-h-full w-full max-w-6xl flex-col gap-5 px-5 py-8">
      <Link
        className="w-fit text-xs text-muted-foreground hover:underline"
        href="/jobs"
      >
        ← Jobs
      </Link>
      <h1 className="text-xl font-semibold tracking-tight">Create job</h1>
      {loading ? (
        <p className="text-sm text-muted-foreground" role="status">
          Checking editor access…
        </p>
      ) : canEdit ? (
        <Suspense fallback={<p role="status">Loading job editor…</p>}>
          <JobDraftWorkspace />
        </Suspense>
      ) : (
        <p className="text-sm text-muted-foreground">
          Sign in as an editor to create a job.
        </p>
      )}
    </main>
  );
}
