"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useVisibilityTrackCapability } from "@camera-path/api/project/use-visibility-track-capability";
import { useProjectId } from "@camera-path/store";
import { useSyncExternalStore } from "react";
import { VisibilityTrackEditor } from "./visibility-track-editor";

export function VisibilityTrackAuthoring() {
  const projectId = useProjectId();
  const { canEdit, editorSettingsAuth } = useAuth();
  const authority = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    editorSettingsAuth.read,
  );
  const capability = useVisibilityTrackCapability(
    canEdit && authority.kind === "editor",
  );
  if (!canEdit || authority.kind !== "editor") return null;

  // Only a project/session change retires this draft owner; capability governs
  // what it can do, not whether its unsaved draft survives.
  return (
    <VisibilityTrackEditor
      key={`${projectId}:${authority.sessionId}`}
      projectId={projectId}
      authority={authority}
      capability={capability}
    />
  );
}
