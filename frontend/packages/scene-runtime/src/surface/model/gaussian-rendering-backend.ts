import type { GaussianCloudLoadProgress } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-load-progress";
import type {
  Camera,
  Intersection,
  Material,
  Object3D,
  Ray,
  Scene,
} from "three";

import type {
  GaussianCloudSource,
  SceneSurfaceBounds,
  SceneSurfaceHit,
  SceneSurfacePoint,
} from "@camera-path/scene-runtime/surface/model/scene-surface-types";

export interface GaussianCloudOptions {
  name?: string;
  worldMatrix?: readonly number[];
  signal?: AbortSignal;
  onProgress?: (progress: GaussianCloudLoadProgress) => void;
}

interface GaussianHighlightVolumeBaseOptions {
  position: SceneSurfacePoint;
  radius: number;
}

export interface GaussianColorHighlightVolumeOptions extends GaussianHighlightVolumeBaseOptions {
  bottomOffset: number;
  color: SceneSurfacePoint;
  height: number;
  strength: number;
  type: "color";
}

export interface GaussianRippleHighlightVolumeOptions extends GaussianHighlightVolumeBaseOptions {
  amplitude: number;
  speed: number;
  tintColor: SceneSurfacePoint;
  tintStrength: number;
  type: "ripple";
  verticalCoreRadius: number;
  verticalFalloffRadius: number;
  wavelength: number;
}

export type GaussianHighlightVolumeOptions =
  GaussianColorHighlightVolumeOptions | GaussianRippleHighlightVolumeOptions;

export interface GaussianHighlightVolumeInstance {
  dispose(): void;
  update(options: GaussianHighlightVolumeOptions): void;
}

export interface GaussianCloudInstance {
  readonly bounds: SceneSurfaceBounds | null;
  readonly object: Object3D;
  setInteractionState(hovered: boolean, selected: boolean): void;
  setGroupFocusOutside?(outside: boolean): void;
  dispose(): void;
  getHit(intersection: Intersection<Object3D>, ray: Ray): SceneSurfaceHit;
}

export interface NativeVisibilityGate {
  ready(
    scene: Scene,
    camera: Camera,
    requireCurrent: boolean,
    prepare: boolean,
    requireTransforms?: boolean,
  ): boolean;
  draw(draw: () => void): void;
  /** After a failed exit, release auto-update and draw without stale native geometry. */
  drawWithoutGaussians?(draw: () => void): void;
  dispose(): void;
}

export interface GaussianRenderingBackend {
  createViewportFadeMaterial?(
    material: Material,
  ): import("./viewport-fade-material").ViewportFadeMaterial | undefined;
  /** These opaque lists also feed the renderer's transmission prepass. */
  readonly fadeInOpaqueTransmissionPass?: boolean;
  /** Extend viewport admission for backends that present asynchronously staged membership. */
  beginViewportVisibility?(): NativeVisibilityGate;
  /** Fully render a static viewer frame, including asynchronous GPU sorting. */
  renderStillFrame?(scene: Scene, camera: Camera): Promise<void>;
  /** Caller owns an isolated six-face float32 scene-depth capture. */
  createDepthCapture?(
    faceSize: number,
  ): import("../depth/scene-depth-capture").SceneDepthCapture;
  createLidar?(
    settings: import("@camera-path/scene-runtime/surface/model/gaussian-lidar").GaussianLidarSettings,
  ): import("@camera-path/scene-runtime/surface/model/gaussian-lidar").GaussianLidarInstance;
  /** Optional scene object that must contain every cloud object (Spark uses it). */
  readonly container: Object3D | null;
  createCloud(
    source: GaussianCloudSource,
    options?: GaussianCloudOptions,
  ): Promise<GaussianCloudInstance>;
  createHighlightVolume(
    options: GaussianHighlightVolumeOptions,
  ): GaussianHighlightVolumeInstance;
  invalidate(): void;
  isDepthEnabled?(): boolean;
  setDepthEnabled?(enabled: boolean): void;
  dispose(): void;
}
