import type { SceneSurfaceBackground } from "@camera-path/scene-runtime/surface";
import type { ReactNode } from "react";
import type { EditorRenderer } from "../editor-window-api";
export interface SceneViewportProps {
  bottomOverlayHeight?: number;
  previewing?: boolean;
  onScenePointerLeave?: () => void;
}
export interface SceneViewportRenderContext {
  background: SceneSurfaceBackground;
  dark: boolean;
}
export interface SceneViewportFrameProps {
  onScenePointerLeave?: () => void;
  previewing?: boolean;
  available: boolean | null | undefined;
  unavailableMessage?: string;
  editorRenderer?: EditorRenderer;
  renderScene: (context: SceneViewportRenderContext) => ReactNode;
}
