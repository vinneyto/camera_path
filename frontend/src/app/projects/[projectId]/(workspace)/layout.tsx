import type { ReactNode } from "react";
import { ProjectProviders } from "@host/providers/project-providers";
import { ProjectWorkspace } from "@host/ui/project-workspace";

export default async function ProjectWorkspaceLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return (
    <ProjectProviders key={projectId} projectId={projectId}>
      <ProjectWorkspace
        projectId={projectId}
        commentEventsOrigin={
          process.env.CAMERA_PATH_COMMENT_EVENTS_ORIGIN ?? null
        }
      />
      {children}
    </ProjectProviders>
  );
}
