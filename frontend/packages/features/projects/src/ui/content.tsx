"use client";
import {
  useCreateProjectMutation,
  useDeleteProjectMutation,
  useDuplicateProject,
} from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useProjectsCatalog } from "@camera-path/api/resources";
import { useRouter } from "next/navigation";
import { NamedCreateForm } from "@camera-path/ui-kit/named-create-form";

import { ProjectList } from "./project-list";
export function ProjectsContent() {
  const query = useProjectsCatalog();
  const canEdit = useAuth().canEdit;
  const create = useCreateProjectMutation();
  const deletion = useDeleteProjectMutation();
  const duplication = useDuplicateProject();
  const go = useRouter().push;
  const error =
    query.error?.message ??
    duplication.errorMessage ??
    create.error?.message ??
    deletion.error?.message;
  return (
    <>
      {canEdit && (
        <div className="mb-4">
          <NamedCreateForm
            label="Project name"
            placeholder="New project name"
            disabled={create.isPending}
            onCreate={async (name) => {
              try {
                const project = await create.mutateAsync(name);
                await go(`/projects/${project.id}`);
                return true;
              } catch {
                return false;
              }
            }}
          />
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive"
        >
          {error}
        </p>
      )}
      <ProjectList
        loading={query.isPending}
        projects={query.data?.data ?? []}
        deletingProjectId={deletion.isPending ? deletion.variables : undefined}
        duplicatingProjectId={duplication.projectId}
        onDuplicate={async (project) => {
          if (!canEdit) return;
          const copy = await duplication.duplicate(project);
          if (copy) go(`/projects/${encodeURIComponent(copy.id)}`);
        }}
        onDelete={(project) => {
          if (
            canEdit &&
            window.confirm(
              `Delete “${project.name}”? This action cannot be undone.`,
            )
          )
            deletion.mutate(project.id);
        }}
      />
    </>
  );
}
