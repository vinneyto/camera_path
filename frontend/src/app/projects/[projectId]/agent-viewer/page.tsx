import { ProjectProviders } from "@host/providers/project-providers";
import { AgentViewer } from "@host/ui/agent-viewer/agent-viewer";

export default async function AgentViewerPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ renderer?: string | string[] }>;
}) {
  const { projectId } = await params;
  const { renderer } = await searchParams;
  return (
    <ProjectProviders key={projectId} projectId={projectId}>
      <AgentViewer projectId={projectId} renderer={renderer ?? "webgl"} />
    </ProjectProviders>
  );
}
