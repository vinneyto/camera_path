"use client";
import { EditorOnly } from "../ports/editor-only";

import { LoaderCircle } from "lucide-react";
import { useState } from "react";

import type { ProjectMetadata } from "@camera-path/types/api";
import { getGetProjectCoverUrl } from "@camera-path/api/client/generated/client";
import { ContextMenu, type ContextMenuPosition } from "@camera-path/ui-kit";
import { ListCard } from "@camera-path/ui-kit/list-card";

interface ProjectListProps {
  deletingProjectId?: string;
  loading: boolean;
  onDelete: (project: ProjectMetadata) => void;
  projects: ProjectMetadata[];
}

interface ProjectMenuState extends ContextMenuPosition {
  project: ProjectMetadata;
}

export function ProjectList({
  deletingProjectId,
  loading,
  onDelete,
  projects,
}: ProjectListProps) {
  const [menu, setMenu] = useState<ProjectMenuState | null>(null);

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
    <>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {projects.map((project) => (
          <li key={project.id}>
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
              busy={deletingProjectId === project.id}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ project, x: event.clientX, y: event.clientY });
              }}
            >
              <p className="text-[11px] text-muted-foreground">
                {project.anchor_count} anchors · {project.segment_count}{" "}
                segments
              </p>
            </ListCard>
          </li>
        ))}
      </ul>
      <EditorOnly>
        <ContextMenu
          items={
            menu
              ? [
                  {
                    destructive: true,
                    disabled: deletingProjectId === menu.project.id,
                    label: "Delete project",
                    onSelect: () => onDelete(menu.project),
                  },
                ]
              : []
          }
          onClose={() => setMenu(null)}
          position={menu}
        />
      </EditorOnly>
    </>
  );
}
