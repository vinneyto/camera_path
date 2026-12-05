"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import Link from "next/link";
import { Suspense } from "react";
import { JobDraftWorkspace } from "./job-draft-workspace";

export function JobCreatePage() {
  const { canEdit, loading } = useAuth();
  const header = (
    <header className="flex shrink-0 items-center gap-3 border-b px-3 py-2.5 md:h-11 md:px-4 md:py-0">
      <Link
        className="text-xs text-muted-foreground hover:underline"
        href="/jobs"
      >
        ← Jobs
      </Link>
      <h1 className="text-sm font-semibold">Create job</h1>
    </header>
  );
  return (
    <main className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      {!loading && canEdit ? (
        <Suspense
          fallback={
            <>
              {header}
              <p className="p-4 text-sm text-muted-foreground" role="status">
                Loading job editor…
              </p>
            </>
          }
        >
          <JobDraftWorkspace header={header} />
        </Suspense>
      ) : (
        <>
          {header}
          {loading ? (
            <p className="p-4 text-sm text-muted-foreground" role="status">
              Checking editor access…
            </p>
          ) : (
            <p className="p-4 text-sm text-muted-foreground">
              Sign in as an editor to create a job.
            </p>
          )}
        </>
      )}
    </main>
  );
}
