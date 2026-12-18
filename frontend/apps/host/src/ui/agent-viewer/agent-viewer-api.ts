import type { CommentSceneView } from "@camera-path/types/api";

export interface ViewerCamera {
  projection: number[];
  view: number[];
  ndcDepth: "minus_one_to_one" | "zero_to_one";
}
export interface ViewerViewport {
  cssWidth: number;
  cssHeight: number;
  rasterWidth: number;
  rasterHeight: number;
}
export interface ViewerStatus {
  state: "loading" | "ready" | "error";
  renderer: "webgl" | null;
  revision: number | null;
  error: string | null;
}
export interface ViewerFrame {
  renderer: "webgl";
  revision: number;
  sceneView: CommentSceneView;
}
export interface AgentViewerApi {
  getStatus(): ViewerStatus;
  setCamera(camera: ViewerCamera): void;
  setViewport(viewport: ViewerViewport): void;
  ready(): Promise<ViewerFrame>;
  waitForFrame(): Promise<ViewerFrame>;
  capture(): Promise<ViewerFrame & { png: string }>;
}
declare global {
  interface Window {
    scene?: AgentViewerApi;
  }
}
