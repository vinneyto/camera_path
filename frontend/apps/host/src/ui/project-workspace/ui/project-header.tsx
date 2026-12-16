import { Slot } from "@camera-path/slots";

import {
  DESKTOP_WORKSPACE_HEADER_HEIGHT,
  FLOATING_PANEL_Z_INDEX,
} from "@camera-path/ui-kit";
import { InferenceWorkerIndicator } from "@host/ui/app-shell/inference-worker-indicator";
import { WorkspaceCommands } from "@host/ui/commands/workspace-commands";

interface ProjectHeaderProps {
  title: string;
  revision: number;
}

export function ProjectHeader({ title, revision }: ProjectHeaderProps) {
  return (
    <header
      className={`relative grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b bg-background px-2 py-1 md:grid-cols-[minmax(0,1fr)_minmax(0,min(360px,28vw))_minmax(0,1fr)] md:px-4 md:py-0 ${DESKTOP_WORKSPACE_HEADER_HEIGHT}`}
      style={{
        zIndex: FLOATING_PANEL_Z_INDEX + 1,
      }}
    >
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0">
          <h1 className="truncate text-xs font-semibold">{title}</h1>
          <p className="text-[9px] text-muted-foreground">
            Revision {revision}
          </p>
        </div>
      </div>
      <div className="pointer-events-none absolute left-3 right-16 top-full mt-3 min-w-0 max-md:group-has-[[data-scene-annotation=mobile]]/project-workspace:invisible md:pointer-events-auto md:static md:mt-0">
        <WorkspaceCommands floatingOnMobile />
      </div>
      <div className="col-start-2 flex min-w-0 items-center justify-end gap-2 md:col-start-3">
        <div className="hidden md:contents">
          <InferenceWorkerIndicator />
        </div>
        <Slot name="project.headerStatus" />
      </div>
    </header>
  );
}
