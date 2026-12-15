"use client";
import {
  useEditorTool,
  usePlaybackState,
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
  const { playing } = usePlaybackState();
  return preferences.showGrid ? (
    <SceneGridView
      dark={services.dark}
      interactive={
        services.interactive &&
        (activeTool === "comment" ||
          activeTool === "cloud" ||
          (mobile && services.canEdit && !playing && activeTool === null))
      }
      placementEvents={events}
    />
  ) : null;
}
