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

export interface PresentedSceneFrame {
  sequence: number;
  sceneView: CommentSceneView;
}

/** One queued pixel snapshot; metadata waits share the same presentation callback. */
export class ViewportFrameCapture {
  private pending?: (capture?: Capture, frame?: PresentedSceneFrame) => void;
  private invalidate?: () => void;
  private renderedFrame?: PresentedSceneFrame;
  private sequence = 0;
  private waiters = new Set<(frame?: PresentedSceneFrame) => void>();
  private failure?: string;

  get error() {
    return this.failure;
  }

  restore() {
    this.failure = undefined;
    this.invalidate?.();
  }

  connect(invalidate: () => void) {
    this.invalidate = invalidate;
    this.renderedFrame = undefined;
    this.failure = undefined;
    if (this.waiters.size) invalidate();
    return () => {
      if (this.invalidate !== invalidate) return;
      this.invalidate = undefined;
      this.renderedFrame = undefined;
      this.waiters.forEach((finish) => finish());
      this.pending?.();
    };
  }

  recordView(view: CommentSceneView | undefined) {
    if (!this.invalidate) return;
    this.renderedFrame = view
      ? { sequence: ++this.sequence, sceneView: view }
      : undefined;
    if (this.renderedFrame) {
      const frame = this.renderedFrame;
      this.waiters.forEach((finish) => finish(frame));
    }
  }

  fail(error: string) {
    this.failure = error;
    this.recordView(undefined);
    this.waiters.forEach((finish) => finish());
    this.pending?.();
  }

  readFrame(): PresentedSceneFrame | undefined {
    return this.renderedFrame;
  }

  waitForFrame(signal: AbortSignal): Promise<PresentedSceneFrame> {
    return new Promise((resolve, reject) => {
      if (signal.aborted || this.error || this.waiters.size >= 16) {
        reject(
          new Error(this.error ?? "Cannot queue another scene frame wait."),
        );
        return;
      }
      const abort = () => finish();
      const timer = setTimeout(abort, 4000);
      const finish = (frame?: PresentedSceneFrame) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.waiters.delete(finish);
        if (frame) resolve(frame);
        else reject(new Error(this.error ?? "No scene frame was presented."));
      };
      this.waiters.add(finish);
      signal.addEventListener("abort", abort, { once: true });
      this.invalidate?.();
    });
  }

  /** The frame already presented at Send, not a future camera pose. */
  readView(): CommentSceneView | undefined {
    return this.renderedFrame?.sceneView;
  }

  request(signal: AbortSignal): Promise<CapturedSceneFrame> {
    return this.queueCapture(signal, (capture) => capture());
  }

  requestPresentedPixels(signal: AbortSignal) {
    return this.queueCapture(signal, (capture, frame) => {
      if (!frame) throw new Error("The presented scene frame is not usable.");
      return { frame, pixels: capture().pixels };
    });
  }

  private queueCapture<T>(
    signal: AbortSignal,
    read: (capture: Capture, frame?: PresentedSceneFrame) => T,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.invalidate || this.error || signal.aborted || this.pending) {
        reject(
          new Error(this.error ?? "The scene frame is not ready to capture."),
        );
        return;
      }
      const abort = () => finish();
      const timer = setTimeout(abort, 4000);
      const finish = (capture?: Capture, frame?: PresentedSceneFrame) => {
        this.pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        try {
          if (!capture)
            throw new Error(this.error ?? "Could not capture the scene frame.");
          resolve(read(capture, frame));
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
    this.pending?.(capture, this.renderedFrame);
  }
}
