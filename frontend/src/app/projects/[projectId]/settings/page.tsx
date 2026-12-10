import { Slot } from "@camera-path/slots";
import { ProjectProviders } from "@host/providers/project-providers";

export default async function ProjectSettingsPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return (
    <ProjectProviders key={projectId} projectId={projectId}>
      <Slot name="project.settings" />
    </ProjectProviders>
  );
}
