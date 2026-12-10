"use client";

import {
  getGetProjectCoverUrl,
  useGetProject,
} from "@camera-path/api/client/generated/client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useProjectId } from "@camera-path/store";
import { ArrowLeft } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { ProjectCoverForm } from "./project-cover-form";

export function ProjectSettings() {
  const projectId = useProjectId();
  const query = useGetProject(projectId);
  const { canEdit } = useAuth();
  const project = query.data?.status === 200 ? query.data.data : null;
  const coverVersion = project?.cover_version;
  const error =
    query.error instanceof Error ? query.error.message : query.error?.detail;

  return (
    <main className="mx-auto w-full max-w-2xl space-y-6 px-4 py-5 sm:px-6 sm:py-8">
      <header className="space-y-2">
        <Link
          href={`/projects/${encodeURIComponent(projectId)}`}
          className="inline-flex min-h-10 items-center gap-2 rounded-md text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to project
        </Link>
        <h1 className="text-xl font-semibold">Project settings</h1>
        {project && (
          <p className="break-words text-sm text-muted-foreground">
            {project.name}
          </p>
        )}
      </header>
      {query.isPending && <p role="status">Loading project settings…</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {project && (
        <section
          aria-labelledby="project-cover-heading"
          className="space-y-4 rounded-lg border p-4 sm:p-5"
        >
          <h2 id="project-cover-heading" className="font-medium">
            Project cover
          </h2>
          {coverVersion ? (
            <Image
              src={getGetProjectCoverUrl(
                encodeURIComponent(projectId),
                encodeURIComponent(coverVersion),
              )}
              alt="Current project cover"
              width={1200}
              height={630}
              unoptimized
              className="h-auto w-full rounded-md bg-muted"
            />
          ) : (
            <p className="rounded-md border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
              No cover set.
            </p>
          )}
          {canEdit && (
            <ProjectCoverForm
              projectId={projectId}
              hasCover={Boolean(coverVersion)}
            />
          )}
        </section>
      )}
    </main>
  );
}
