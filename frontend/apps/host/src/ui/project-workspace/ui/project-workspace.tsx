"use client";
import { Slot } from "@camera-path/slots";
import type { CSSProperties } from "react";

import { LoaderCircle } from "lucide-react";

import {
  useCompiledTrajectoryQuery,
  useProjectQuery,
} from "@camera-path/api/project";
import { useProjectUpdates } from "@camera-path/api/project/use-project-updates";
import { useCommentUpdates } from "@camera-path/api/resources/use-comment-updates";
import { ProjectRecordingContext } from "@camera-path/ui-kit/project-recording-context";
import { useUserSettings } from "@camera-path/store";

import { ProjectHeader } from "@host/ui/project-workspace/ui/project-header";
import { ProjectScene } from "@host/ui/project-workspace/ui/project-scene";
import { ProjectCommentRoute } from "./project-comment-route";
import { useSceneHistoryShortcuts } from "./use-scene-history-shortcuts";
import { useClearSceneSelectionOnEscape } from "./use-clear-scene-selection-on-escape";
import { useProjectRecording } from "./use-project-recording";
import { useElementHeight } from "./use-element-height";

interface ProjectWorkspaceProps {
  projectId: string;
  commentEventsOrigin: string | null;
}

export function ProjectWorkspace({
  projectId,
  commentEventsOrigin,
}: ProjectWorkspaceProps) {
  useClearSceneSelectionOnEscape();
  const { webGpuTileRenderer, ready: settingsReady } = useUserSettings();
  const projectQuery = useProjectQuery(projectId);
  const trajectoryQuery = useCompiledTrajectoryQuery(projectId);
  // The LiDAR exception applies only while the independently loaded compiled
  // trajectory is healthy as well.
  const project =
    projectQuery.lidarUnavailable && trajectoryQuery.error
      ? undefined
      : projectQuery.data;
  useProjectUpdates(projectId, project !== undefined);
  useCommentUpdates(
    project?.id === projectId ? project.id : undefined,
    commentEventsOrigin,
  );
  const queryError = projectQuery.error ?? trajectoryQuery.error;
  const pending =
    projectQuery.isPending || trajectoryQuery.isPending || !settingsReady;
  const { elementRef, height } = useElementHeight(!pending && !!project);
  const { recording, viewport } = useProjectRecording(!pending && !!project);
  useSceneHistoryShortcuts(projectId, !pending && !!project && !recording);
  const bottomOverlayHeight = !recording && height ? height + 12 : 0;

  if (pending) {
    return (
      <main className="flex h-full items-center justify-center">
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
      </main>
    );
  }

  if (!project) {
    return (
      <main className="flex h-full items-center justify-center p-6 text-xs text-destructive">
        {queryError instanceof Error ? queryError.message : "Project not found"}
      </main>
    );
  }

  return (
    <ProjectRecordingContext.Provider value={recording}>
      <main
        ref={viewport}
        className="group/project-workspace relative grid h-full min-h-0 grid-cols-1 grid-rows-1 overflow-hidden md:[&:has([data-project-sidebar]>:not([inert]))]:grid-cols-[minmax(0,1fr)_300px]"
        style={
          {
            "--project-bottom-overlay": `${bottomOverlayHeight}px`,
            "--project-timeline-inset": height
              ? `calc(${height}px + var(--spacing) * 3)`
              : undefined,
          } as CSSProperties
        }
      >
        <ProjectCommentRoute projectId={projectId} />
        <Slot name="project.root" />
        <div className="flex min-h-0 min-w-0 flex-col">
          <ProjectHeader title={project.name} revision={project.revision} />
          <ProjectScene
            rendererBackend={webGpuTileRenderer ? "webgpu" : "webgl"}
            bottomOverlayRef={elementRef}
            bottomOverlayHeight={bottomOverlayHeight}
            recording={recording}
          />
        </div>
        <div data-project-sidebar className="contents">
          <Slot name="project.sidebar" />
        </div>
      </main>
    </ProjectRecordingContext.Provider>
  );
}
