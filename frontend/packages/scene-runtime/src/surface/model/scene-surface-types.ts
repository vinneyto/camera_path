import type { GaussianCloudLoadProgress } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-load-progress";
import type { ThreeElement, ThreeEvent } from "@react-three/fiber";
import type { Object3D } from "three";
import type {
  CommentPlacementFrame,
  CommentPreviewHit,
} from "@camera-path/types/editor-state";

export type SceneSurfacePoint = [number, number, number];
/** Display sRGB components in [0, 1], followed by alpha. */
export type SceneSurfaceBackground = readonly [number, number, number, number];

export interface SceneSurfaceBounds {
  center: SceneSurfacePoint;
  radius: number;
  min?: SceneSurfacePoint;
  max?: SceneSurfacePoint;
}

export interface SceneSurfaceHit {
  placementFrame?: CommentPlacementFrame;
  placementRevision?: number;
  normal: SceneSurfacePoint;
  position: SceneSurfacePoint;
  /** Project instance that owns the intersected surface, if attributable. */
  sceneObjectId?: string;
  /** A saved group contact; position above remains the actual raycast point. */
  groupCommentPlacement?: {
    assembledPosition: SceneSurfacePoint;
    isCurrent: () => boolean;
    isWritable?: () => boolean;
  };
  commentPreview?: CommentPreviewHit;
  /** Some splat raycasters return depth only. Resolve a local normal only for tools that need it. */
  resolveSurfaceNormal?: () => SceneSurfacePoint | null;
}

export interface SceneSurfaceReady {
  bounds: SceneSurfaceBounds;
}

/** Proposal files share immutable bytes, not renderer objects. Ordinary URLs fall through. */
export type ReadPublicSceneAsset = (
  url: string,
  consumer: AbortSignal,
) => { promise: Promise<Blob>; signal: AbortSignal; ready(): void } | undefined;

export type SceneSurfacePointerHandler = (
  hit: SceneSurfaceHit,
  event: ThreeEvent<PointerEvent>,
) => void;

export interface SceneSurfaceProps extends Omit<
  ThreeElement<typeof Object3D>,
  "args" | "dispose"
> {
  onError?: (error: Error) => void;
  onLoading?: () => void;
  onProgress?: (progress: GaussianCloudLoadProgress) => void;
  /** Initial pose for the first view-dependent cut, before the object mounts. */
  initialWorldMatrix?: readonly number[];
  onReady?: (surface: SceneSurfaceReady) => void;
  onSurfaceClick?: (hit: SceneSurfaceHit) => void;
  onSurfacePointerDown?: SceneSurfacePointerHandler;
  onSurfacePointerMove?: SceneSurfacePointerHandler;
  onSurfacePointerUp?: SceneSurfacePointerHandler;
  /** Lighten this cloud only, without changing its source or transform. */
  hovered?: boolean;
  selected?: boolean;
  focusOutside?: boolean;
  /** Project instance ID supplied by the owner of this surface. */
  sceneObjectId?: string;
  /** Controls R3F pointer events; the object remains available to scene raycasts. */
  raycastable?: boolean;
  /** R3F comment gestures only, never the canonical placement raycast. */
  commentOnly?: boolean;
  /** Preload and report readiness without attaching the same Object3D twice. */
  renderObject?: boolean;
  /** Identifies a cloud transferred between placement preview and project scene. */
  resourceKey?: string;
  /** Immutable file identity for the authorized byte cache, separate from placement. */
  fileKey?: string;
  source: GaussianCloudSource;
}

export type GaussianCloudSource =
  | { kind: "url"; url: string; format?: "ply" | "sog" }
  | { buffer: ArrayBuffer; kind: "buffer"; name?: string };
