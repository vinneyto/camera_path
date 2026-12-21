import type { SceneObject } from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";
import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";
import type { CanvasCssPoint } from "./viewport-canvas-selection";

export interface PlacementDraft {
  move(point: CanvasCssPoint): { position: Vec3; normal: Vec3 };
  cancel(): void;
  confirm(): Promise<SceneObject>;
}

export interface TransformDraft {
  preview(changes: Partial<SceneObjectTransform>): SceneObjectTransform;
  cancel(): void;
  commit(): Promise<SceneObject>;
}

export interface SceneEditLifetime {
  signal: AbortSignal;
  assertWritable(): void;
}

export interface SceneEditsPort {
  beginPlacement(assetId: string, lifetime: SceneEditLifetime): PlacementDraft;
  beginTransform(
    placementId: string,
    lifetime: SceneEditLifetime,
  ): TransformDraft;
}

/** Only supplied by the mounted, live SceneModels owner. */
export class ViewportSceneEdits {
  private port: SceneEditsPort | null = null;

  connect = (port: SceneEditsPort) => {
    this.port = port;
    return () => {
      if (this.port === port) this.port = null;
    };
  };

  get current() {
    return this.port;
  }
}
