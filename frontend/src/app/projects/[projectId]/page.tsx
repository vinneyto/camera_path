export { generateProjectMetadata as generateMetadata } from "@host/server/project-share-metadata";
import { ProjectProviders } from "@host/providers/project-providers";
import { ProjectWorkspace } from "@host/ui/project-workspace";
export default async function ProjectPage({
  params,
}: {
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
    </ProjectProviders>
  );
}
