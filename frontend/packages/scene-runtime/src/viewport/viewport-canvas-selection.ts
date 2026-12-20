export interface CanvasCssPoint {
  x: number;
  y: number;
}

/** A single pick from the mounted canvas. A clickable marker is not a selection. */
export interface CanvasSelectionHit {
  kind: "selectable" | "clickable";
  id: string;
}

export interface CanvasSelectionPort {
  pick(point: CanvasCssPoint): CanvasSelectionHit | null;
  selectAt(
    point: CanvasCssPoint,
    authorizeActivation: () => void,
  ): CanvasSelectionHit | null;
  clear(): void;
}

/** Stable registration owned by one viewport; the actual picker belongs to SceneSelect. */
export class ViewportCanvasSelection {
  private port: CanvasSelectionPort | null = null;

  connect = (port: CanvasSelectionPort) => {
    this.port = port;
    return () => {
      if (this.port === port) this.port = null;
    };
  };

  get current() {
    return this.port;
  }
}
