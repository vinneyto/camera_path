import type { Anchor, Vec3 } from "@camera-path/types/project";
import type { SceneEditLifetime } from "./viewport-scene-edits";

export interface AnchorPlacementPreview {
  surfacePosition: Vec3;
  position: Vec3;
  lift: number;
}

export interface AnchorPlacementDraft {
  previewHeight(lift: number): AnchorPlacementPreview;
  confirm(): Promise<Anchor>;
  cancel(): void;
}

export interface AnchorPlacementPort {
  begin(commentId: string, lifetime: SceneEditLifetime): AnchorPlacementDraft;
}

/** Only supplied by the mounted, live AnchorsScene owner. */
export class ViewportAnchorPlacement {
  private port: AnchorPlacementPort | null = null;

  connect = (port: AnchorPlacementPort) => {
    this.port = port;
    return () => {
      if (this.port === port) this.port = null;
    };
  };

  get current() {
    return this.port;
  }
}
