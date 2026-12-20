import type { SceneSurfaceBackground } from "@camera-path/scene-runtime/surface";
import type { ReactNode } from "react";
import type { EditorRenderer } from "../editor-window-api";
export interface SceneViewportProps {
  bottomOverlayHeight?: number;
  onScenePointerLeave?: () => void;
}
export interface SceneViewportRenderContext {
  background: SceneSurfaceBackground;
  dark: boolean;
}
export interface SceneViewportFrameProps {
  onScenePointerLeave?: () => void;
  available: boolean | null | undefined;
  unavailableMessage?: string;
  editorRenderer?: EditorRenderer;
  renderScene: (context: SceneViewportRenderContext) => ReactNode;
}
