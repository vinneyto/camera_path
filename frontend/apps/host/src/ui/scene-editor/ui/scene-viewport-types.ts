import type { SceneSurfaceBackground } from "@camera-path/scene-runtime/surface";
import type { ReactNode } from "react";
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
  renderScene: (context: SceneViewportRenderContext) => ReactNode;
}
