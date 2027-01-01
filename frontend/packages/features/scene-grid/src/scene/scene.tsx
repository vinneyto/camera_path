"use client";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
  useSceneInteraction,
  useUserSettings,
} from "@camera-path/store";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useSurfaceEvents } from "@camera-path/scene-runtime/viewport/use-surface-events";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { SceneGrid as SceneGridView } from "./scene-grid";
export function SceneGrid() {
  const preferences = useUserSettings();
  const { activeTool } = useEditorTool();
  const services = useSceneServices();
  const events = useSurfaceEvents();
  const mobile = useMobileScene();
  const { cameraMode } = useCameraState();
  const { groupPath } = useSceneInteraction();
  const { playing } = usePlaybackState();
  const mobilePlacement =
    mobile && services.canEdit && !playing && activeTool === null;
  const commentPlacement = activeTool === "comment" || mobilePlacement;
  return preferences.showGrid ? (
    <SceneGridView
      dark={services.dark}
      interactive={
        (services.interactive &&
          (commentPlacement || activeTool === "cloud")) ||
        (cameraMode === "trajectory" &&
          mobilePlacement &&
          !services.capturePresentation &&
          !services.applyHandoff)
      }
      // In group focus, a comment must hit a saved part. Empty space (including
      // where an exploded part used to be) is not a group contact.
      placementEvents={commentPlacement && groupPath.length ? {} : events}
    />
  ) : null;
}
