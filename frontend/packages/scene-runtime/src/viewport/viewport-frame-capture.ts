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
  private connection?: {
    invalidate: () => void;
    readError?: () => string | undefined;
    disconnect: () => void;
  };
  private sessionObservers = new Set<(connected: boolean) => void>();
  private captureObservers = new Set<() => void>();
  private renderedFrame?: PresentedSceneFrame;
  private sequence = 0;
  private rendererGeneration = 0;
  private waiters = new Set<(frame?: PresentedSceneFrame) => void>();
  private failure?: string;

  get error() {
    return this.failure;
  }

  // Cancellation followed by another request in the same turn must not
  // inherit the previous request's canonical readiness.
  readPixelRequest = (): object | undefined => this.pending;

  observePixelRequest = (listener: () => void) => {
    this.captureObservers.add(listener);
    return () => {
      this.captureObservers.delete(listener);
    };
  };

  private cancelRequests() {
    this.waiters.forEach((finish) => finish());
    this.pending?.finish();
  }

  /** A change of editor retires pending reads and retained editor handles. */
  retireSession() {
    this.cancelRequests();
    this.notifyRendererSession();
  }

  restore() {
    if (this.failure === undefined) return;
    this.failure = undefined;
    this.notifyRendererSession();
    this.connection?.invalidate();
  }

  /** Connections and graphics loss/restoration delimit browser handle lifetimes. */
  observeRendererSession(listener: (connected: boolean) => void) {
    this.sessionObservers.add(listener);
    listener(this.connection !== undefined);
    return () => {
      this.sessionObservers.delete(listener);
    };
  }

  private notifyRendererSession() {
    this.rendererGeneration++;
    this.sessionObservers.forEach((listener) =>
      listener(this.connection !== undefined),
    );
  }

  connect(invalidate: () => void, readError?: () => string | undefined) {
    this.connection?.disconnect();
    this.failure = undefined;
    const connection = {
      invalidate,
      readError,
      disconnect: () => {
        if (this.connection !== connection) return;
        this.connection = undefined;
        this.renderedFrame = undefined;
        this.notifyRendererSession();
        this.cancelRequests();
      },
    };
    this.connection = connection;
    this.notifyRendererSession();
    if (this.waiters.size) invalidate();
    return connection.disconnect;
  }

  /** Check the mounted renderer even between presentation or loss events. */
  checkRenderer() {
    if (this.failure !== undefined) return;
    const error = this.connection?.readError?.();
    if (error !== undefined) this.fail(error);
  }

  /** Group surface contacts require a live renderer that has actually presented. */
  capturePresentedRenderer(): (() => boolean) | undefined {
    this.checkRenderer();
    if (!this.connection || !this.renderedFrame || this.failure !== undefined)
      return;
    const generation = this.rendererGeneration;
    return () => {
      if (this.rendererGeneration !== generation) return false;
      this.checkRenderer();
      return this.rendererGeneration === generation;
    };
  }

  recordView(view: CommentSceneView | undefined) {
    if (!this.connection || this.failure !== undefined) return;
    this.renderedFrame = view
      ? { sequence: ++this.sequence, sceneView: view }
      : undefined;
    if (this.renderedFrame) {
      const frame = this.renderedFrame;
      this.waiters.forEach((finish) => finish(frame));
    }
  }

  fail(error: string) {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.renderedFrame = undefined;
    this.cancelRequests();
    this.notifyRendererSession();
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
        this.captureObservers.forEach((notify) => notify());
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
      this.captureObservers.forEach((notify) => notify());
      signal.addEventListener("abort", abort, { once: true });
      this.connection.invalidate();
    });
  }

  accept(capture: Capture) {
    if (this.pending?.requiresPresentation && !this.renderedFrame) return;
    this.pending?.finish(capture, this.renderedFrame);
  }
}
