import type {
  CommentAnnotationCreate,
  CommentSceneView,
} from "@camera-path/types/api";
import {
  MAX_COMMENT_RASTER_PIXELS,
  MAX_COMMENT_RASTER_SIDE,
} from "./comment-raster-limits";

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
  private pending?: {
    requiresPresentation: boolean;
    finish: (capture?: Capture, frame?: PresentedSceneFrame) => void;
  };
  private connection?: { invalidate: () => void; disconnect: () => void };
  private connectionObservers = new Set<(connected: boolean) => void>();
  private renderedFrame?: PresentedSceneFrame;
  private sequence = 0;
  private waiters = new Set<(frame?: PresentedSceneFrame) => void>();
  private failure?: string;

  get error() {
    return this.failure;
  }

  restore() {
    this.failure = undefined;
    this.connection?.invalidate();
  }

  observeConnection(listener: (connected: boolean) => void) {
    this.connectionObservers.add(listener);
    listener(this.connection !== undefined);
    return () => {
      this.connectionObservers.delete(listener);
    };
  }

  connect(invalidate: () => void) {
    this.connection?.disconnect();
    this.failure = undefined;
    const connection = {
      invalidate,
      disconnect: () => {
        if (this.connection !== connection) return;
        this.connection = undefined;
        this.renderedFrame = undefined;
        this.connectionObservers.forEach((listener) => listener(false));
        this.waiters.forEach((finish) => finish());
        this.pending?.finish();
      },
    };
    this.connection = connection;
    this.connectionObservers.forEach((listener) => listener(true));
    if (this.waiters.size) invalidate();
    return connection.disconnect;
  }

  recordView(view: CommentSceneView | undefined) {
    if (!this.connection) return;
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
    this.pending?.finish();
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
      this.connection?.invalidate();
    });
  }

  /** Text-only wire metadata: omit an out-of-contract raster, never invent a different size. */
  readView(): CommentSceneView | undefined {
    const view = this.renderedFrame?.sceneView;
    if (!view) return;
    const { raster_width: width, raster_height: height } = view;
    if (
      width <= MAX_COMMENT_RASTER_SIDE &&
      height <= MAX_COMMENT_RASTER_SIDE &&
      width * height <= MAX_COMMENT_RASTER_PIXELS
    )
      return view;
  }

  request(signal: AbortSignal): Promise<CapturedSceneFrame> {
    return this.queueCapture(signal, false, (capture) => capture());
  }

  requestPresentedPixels(signal: AbortSignal) {
    return this.queueCapture(signal, true, (capture, frame) => {
      if (!frame) throw new Error("The presented scene frame is not usable.");
      return { frame, pixels: capture().pixels };
    });
  }

  private queueCapture<T>(
    signal: AbortSignal,
    requiresPresentation: boolean,
    read: (capture: Capture, frame?: PresentedSceneFrame) => T,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.connection || this.error || signal.aborted || this.pending) {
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
      this.pending = { finish, requiresPresentation };
      signal.addEventListener("abort", abort, { once: true });
      this.connection.invalidate();
    });
  }

  accept(capture: Capture) {
    if (this.pending?.requiresPresentation && !this.renderedFrame) return;
    this.pending?.finish(capture, this.renderedFrame);
  }
}
