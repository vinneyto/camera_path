"use client";
import { useAuth } from "@camera-path/api/identity/auth-provider";

import { LoaderCircle } from "lucide-react";

import type { ProjectMetadata } from "@camera-path/types/api";
import { getGetProjectCoverUrl } from "@camera-path/api/client/generated/client";
import { ContextMenu } from "@camera-path/ui-kit";
import { ListCard } from "@camera-path/ui-kit/list-card";

interface ProjectListProps {
  deletingProjectId?: string;
  loading: boolean;
  onDelete: (project: ProjectMetadata) => void;
  projects: ProjectMetadata[];
}

export function ProjectList({
  deletingProjectId,
  loading,
  onDelete,
  projects,
}: ProjectListProps) {
  const { canEdit } = useAuth();

  if (loading) {
    return (
      <LoaderCircle className="mx-auto mt-16 size-5 animate-spin text-muted-foreground" />
    );
  }

  if (projects.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-10 text-center text-xs text-muted-foreground">
        No projects yet. Create one to start placing camera-path anchors.
      </div>
    );
  }

  return (
    <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {projects.map((project) => {
        const busy = deletingProjectId === project.id;
        return (
          <li key={project.id}>
            <ContextMenu
              activation="contextmenu"
              enabled={canEdit}
              items={[
                {
                  id: "delete",
                  label: "Delete project",
                  destructive: true,
                  disabled: busy,
                },
              ]}
              onSelect={() => onDelete(project)}
              trigger={
                <ListCard
                  href={`/projects/${project.id}`}
                  title={project.name}
                  thumbnailUrl={
                    project.cover_version
                      ? getGetProjectCoverUrl(
                          encodeURIComponent(project.id),
                          encodeURIComponent(project.cover_version),
                        )
                      : null
                  }
                  busy={busy}
                >
                  <p className="text-[11px] text-muted-foreground">
                    {project.anchor_count} anchors · {project.segment_count}{" "}
                    segments
                  </p>
                </ListCard>
              }
            />
          </li>
        );
      })}
    </ul>
  );
}
