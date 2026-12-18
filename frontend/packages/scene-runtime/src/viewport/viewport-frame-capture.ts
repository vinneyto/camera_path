import type {
  CommentAnnotationCreate,
  CommentSceneView,
} from "@camera-path/types/api";

export interface CapturedMarkerOverlay {
  /** Normalized center in the original captured viewport, not the live camera. */
  x: number;
  y: number;
  element: HTMLElement;
}

export type CapturedSceneFrame = Pick<
  CommentAnnotationCreate,
  "css_width" | "css_height" | "view_matrix" | "projection_matrix" | "ndc_depth"
> & {
  pixels: HTMLCanvasElement;
  markerOverlays?: readonly CapturedMarkerOverlay[];
};

type Capture = () => CapturedSceneFrame;

/** One queued snapshot, resolved only by the mounted viewport's rendered frame. */
export class ViewportFrameCapture {
  private pending?: (capture?: Capture) => void;
  private invalidate?: () => void;
  private renderedView?: CommentSceneView;

  connect(invalidate: () => void) {
    this.invalidate = invalidate;
    this.renderedView = undefined;
    return () => {
      if (this.invalidate !== invalidate) return;
      this.invalidate = undefined;
      this.renderedView = undefined;
      this.pending?.();
    };
  }

  recordView(view: CommentSceneView | undefined) {
    if (this.invalidate) this.renderedView = view;
  }

  /** The frame already presented at Send, not a future camera pose. */
  readView(): CommentSceneView | undefined {
    return this.renderedView;
  }

  request(signal: AbortSignal): Promise<CapturedSceneFrame> {
    return new Promise((resolve, reject) => {
      if (!this.invalidate || signal.aborted || this.pending) {
        reject(new Error("The scene frame is not ready to capture."));
        return;
      }
      const abort = () => finish();
      const timer = setTimeout(abort, 4000);
      const finish = (capture?: Capture) => {
        this.pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        try {
          if (!capture) throw new Error("Could not capture the scene frame.");
          resolve(capture());
        } catch (error) {
          reject(error);
        }
      };
      this.pending = finish;
      signal.addEventListener("abort", abort, { once: true });
      this.invalidate();
    });
  }

  accept(capture: Capture) {
    this.pending?.(capture);
  }
}
