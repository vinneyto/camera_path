import type { Camera, Node, Texture, WebGPURenderer } from "three/webgpu";

export interface RenderPipelineLayerOptions {
  /** Device depth contributed by this layer. One means no geometry. */
  depth?: Node<"float">;
  /** Layers with lower order values are composited first. */
  order?: number;
}

export interface RenderPipelineEffectOptions {
  /** Effects with lower order values are applied first. */
  order?: number;
}

export type RenderPipelineEffectTransform = (
  input: Node<"vec4">,
  sceneDepth: Node<"float">,
  /** Register cleanup for resources owned by this invocation, not its inputs. */
  onDispose: (dispose: () => void) => void,
) => Node<"vec4">;

export interface SceneRenderPipeline {
  camera: Camera;
  registerBackground: (texture: Texture) => () => void;
  setBackgroundVisibility?: (visible: boolean) => void;
  registerAfterRender?: (handler: () => void) => () => void;
  /** Transient group focus state for renderer layers that own their own draws. */
  isGroupFocusEnabled?: () => boolean;
  getOpaqueViewDepth: (screenUv: Node) => Node<"float">;
  registerEffect: (
    transform: RenderPipelineEffectTransform,
    options?: RenderPipelineEffectOptions,
  ) => () => void;
  registerLayer: (
    node: Node<"vec4">,
    options?: RenderPipelineLayerOptions,
  ) => () => void;
  renderer: WebGPURenderer;
}

export interface RenderPipelineContextValue extends SceneRenderPipeline {
  /** Returning false skips this submission, including after-render callbacks. */
  registerFrameGuard: (handler: () => boolean) => () => void;
  /** Wrap the actual canvas composite; false skips its completion observers. */
  registerFrameRenderer: (render: (draw: () => void) => boolean) => () => void;
  enableAreaMeasurements: () => () => void;
  enableGroupFocus: () => () => void;
  enableSelectionOutline: () => () => void;
  setSelectionOutlineColor: (color: string) => void;
}

export interface RenderPipelineLayer {
  depth: Node<"float"> | undefined;
  node: Node<"vec4">;
  order: number;
  sequence: number;
}

export interface RenderPipelineEffect {
  order: number;
  sequence: number;
  transform: RenderPipelineEffectTransform;
}
