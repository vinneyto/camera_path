import type {
  CommentAnnotationCreate,
  CommentSceneView,
} from "@camera-path/types/api";
import type {
  CommentPlacementFrame,
  PlaybackState,
} from "@camera-path/types/editor-state";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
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
/** A guard for an ordinary photo, or false to use the explicit comparison path. */
export type ReadOrdinaryCommentScope = (
  selection?: object,
) => (() => boolean) | false | undefined;

export type CommentFramePlayback = Pick<
  CommentPlacementFrame,
  "playback" | "playbackEpoch"
>;

export interface PresentedSceneFrame extends CommentFramePlayback {
  sequence: number;
  sceneView: CommentSceneView;
  elapsedSeconds?: number;
}

export type PresentedDesktopCamera = Readonly<{
  trajectory: CompiledTrajectory;
  playback: PlaybackState;
  sourceEpoch: object;
  isCurrent: () => boolean;
}>;

export type CommentFrameScope = Readonly<{
  presentation?: ScenePresentation;
  isCurrent: () => boolean;
  subscribe: (listener: () => void) => () => void;
}>;

export type ScenePixelRequest = Readonly<{
  requiresPresentation: boolean;
  comment?: CommentFrameScope;
}>;

const retiredCommentFrame =
  "The scene comparison changed. Try Screenshot again.";
const canonicalTimelineCaptureUnavailable =
  "Canonical capture is unavailable while timeline visibility is active or restoring.";

/** One queued pixel snapshot; metadata waits share the same presentation callback. */
export class ViewportFrameCapture {
  private pending?: ScenePixelRequest & {
    finish: (capture?: Capture, frame?: PresentedSceneFrame) => void;
  };
  private connection?: {
    canvas?: HTMLCanvasElement;
    readHtmlTarget?: () => HTMLElement | null;
    invalidate: () => void;
    readError?: () => string | undefined;
    readCommentScope?: (selection?: object) => CommentFrameScope | undefined;
    readOrdinaryCommentScope?: ReadOrdinaryCommentScope;
    requiresTimelineCaptureGuard?: () => boolean;
    readCommentRayView?: () => CommentSceneView | undefined;
    disconnect: () => void;
  };
  private sessionObservers = new Set<(connected: boolean) => void>();
  private captureObservers = new Set<() => void>();
  private renderedFrame?: PresentedSceneFrame;
  private cameraSource?: { trajectory: object; isCurrent: () => boolean };
  private desktopCameraView?: { source: object; view: string };
  private desktopCamera?: {
    frame: PresentedSceneFrame;
    camera: PresentedDesktopCamera;
  };
  private displayed?: Capture;
  private displayedFrame?: PresentedSceneFrame;
  private placements = new WeakMap<
    CommentPlacementFrame,
    {
      stamp: PresentedSceneFrame;
      raster?: CapturedSceneFrame;
      matchesComparison?: (presentation?: ScenePresentation) => boolean;
    }
  >();
  private admitted?: {
    frame: PresentedSceneFrame;
    copy: Capture;
    matchesComparison?: (presentation?: ScenePresentation) => boolean;
  };
  private sequence = 0;
  private rendererGeneration = 0;
  private waiters = new Set<(frame?: PresentedSceneFrame) => void>();
  private failure?: string;

  get error() {
    return this.failure;
  }

  // Cancellation followed by another request in the same turn must not
  // inherit the previous request's canonical readiness.
  readPixelRequest = (): ScenePixelRequest | undefined => this.pending;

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
    this.displayed = undefined;
    this.admitted = undefined;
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
    this.clearCameraSource();
    this.placements = new WeakMap();
    this.sessionObservers.forEach((listener) =>
      listener(this.connection !== undefined),
    );
  }

  connect(
    invalidate: () => void,
    readError?: () => string | undefined,
    readCommentScope?: (selection?: object) => CommentFrameScope | undefined,
    readOrdinaryCommentScope?: ReadOrdinaryCommentScope,
    requiresTimelineCaptureGuard?: () => boolean,
    canvas?: HTMLCanvasElement,
    readCommentRayView?: () => CommentSceneView | undefined,
    readHtmlTarget?: () => HTMLElement | null,
  ) {
    this.connection?.disconnect();
    this.failure = undefined;
    const connection = {
      canvas,
      readHtmlTarget,
      invalidate,
      readError,
      readCommentScope,
      readOrdinaryCommentScope,
      requiresTimelineCaptureGuard,
      readCommentRayView,
      disconnect: () => {
        if (this.connection !== connection) return;
        this.connection = undefined;
        this.renderedFrame = undefined;
        this.displayed = undefined;
        this.admitted = undefined;
        this.notifyRendererSession();
        this.cancelRequests();
      },
    };
    this.connection = connection;
    this.notifyRendererSession();
    if (this.waiters.size) invalidate();
    return connection.disconnect;
  }

  ownsRenderer(disconnect: () => void) {
    return this.connection?.disconnect === disconnect;
  }

  /** DOM ownership only; input still needs the exact presented-source check. */
  readRendererInput() {
    const canvas = this.connection?.canvas;
    const htmlTarget = this.connection?.readHtmlTarget?.();
    if (canvas && htmlTarget?.contains(canvas)) return { canvas, htmlTarget };
  }

  /** Check the mounted renderer even between presentation or loss events. */
  checkRenderer() {
    if (this.failure !== undefined) return;
    const error = this.connection?.readError?.();
    if (error !== undefined) this.fail(error);
  }

  /** Require a live renderer that has presented, optionally for its exact canvas. */
  capturePresentedRenderer(
    canvas?: HTMLCanvasElement,
  ): (() => boolean) | undefined {
    this.checkRenderer();
    if (
      !this.connection ||
      (canvas && this.connection.canvas !== canvas) ||
      !this.renderedFrame ||
      this.failure !== undefined
    )
      return;
    const generation = this.rendererGeneration;
    return () => {
      if (this.rendererGeneration !== generation) return false;
      this.checkRenderer();
      return this.rendererGeneration === generation;
    };
  }

  /** A frame acknowledgement must not borrow a newer draw's source. */
  isPresentedCameraSource(
    canvas: HTMLCanvasElement,
    trajectory: object,
    frame?: PresentedSceneFrame,
  ) {
    const rendererCurrent = this.capturePresentedRenderer(canvas);
    const source = this.cameraSource;
    return (
      !!rendererCurrent &&
      (frame === undefined || frame === this.renderedFrame) &&
      source?.trajectory === trajectory &&
      source.isCurrent() &&
      rendererCurrent()
    );
  }

  clearCameraSource() {
    this.cameraSource = undefined;
    this.desktopCameraView = undefined;
    this.desktopCamera = undefined;
  }

  recordView(
    view: CommentSceneView | undefined,
    elapsedSeconds?: number,
    cameraSource?: { trajectory: object; isCurrent: () => boolean },
    playback?: CommentFramePlayback,
    desktopCamera?: PresentedDesktopCamera,
  ) {
    if (!this.connection || this.failure !== undefined) return;
    this.admitted = undefined;
    this.cameraSource = view ? cameraSource : undefined;
    const camera =
      view &&
      desktopCamera &&
      desktopCamera.playback === playback?.playback &&
      desktopCamera.playback.elapsed === elapsedSeconds &&
      desktopCamera.isCurrent()
        ? desktopCamera
        : undefined;
    if (camera) {
      const signature = JSON.stringify(view);
      // Continuity is lost on the first different submission, even if a
      // later frame returns to the original view. Identical redraws are valid.
      if (
        this.desktopCameraView?.source !== camera.sourceEpoch ||
        this.desktopCameraView.view !== signature
      )
        this.desktopCameraView = {
          source: camera.sourceEpoch,
          view: signature,
        };
    } else this.desktopCameraView = undefined;
    this.renderedFrame = view
      ? {
          sequence: ++this.sequence,
          sceneView: view,
          ...(elapsedSeconds !== undefined && { elapsedSeconds }),
          ...playback,
        }
      : undefined;
    this.desktopCamera =
      this.renderedFrame && camera
        ? { frame: this.renderedFrame, camera }
        : undefined;
    if (this.renderedFrame) {
      const frame = this.renderedFrame;
      this.waiters.forEach((finish) => finish(frame));
    }
  }

  recordDisplayed(capture?: Capture) {
    this.displayed = this.connection && !this.failure ? capture : undefined;
    this.displayedFrame = this.displayed ? this.renderedFrame : undefined;
  }

  createCommentPlacementFrame(): CommentPlacementFrame | undefined {
    const stamp = this.renderedFrame;
    if (stamp?.elapsedSeconds === undefined) return;
    const placement = {
      elapsedSeconds: stamp.elapsedSeconds,
      sceneView: this.readView(),
      ...(stamp.playback && { playback: stamp.playback }),
      ...(stamp.playbackEpoch !== undefined && {
        playbackEpoch: stamp.playbackEpoch,
      }),
    };
    this.placements.set(placement, { stamp });
    return placement;
  }

  /** Read the live receipt for the exact draw; never serialize its authority. */
  readPresentedDesktopCamera(frame: PresentedSceneFrame | undefined) {
    const receipt = this.desktopCamera;
    if (receipt && receipt.frame === frame && receipt.camera.isCurrent())
      return receipt.camera;
  }

  captureDesktopCameraContact(
    canvas: HTMLCanvasElement,
    down?: CommentPlacementFrame,
  ) {
    const view = this.desktopCameraView;
    if (!view) return;
    const rendererCurrent = this.capturePresentedRenderer(canvas);
    if (!rendererCurrent) return;
    const isCurrent = (placement?: CommentPlacementFrame) => {
      const frame = this.renderedFrame;
      return (
        !!placement &&
        this.placements.get(placement)?.stamp === frame &&
        this.desktopCameraView === view &&
        !!this.readPresentedDesktopCamera(frame) &&
        rendererCurrent() &&
        JSON.stringify(this.connection?.readCommentRayView?.()) === view.view
      );
    };
    if (isCurrent(down)) return isCurrent;
  }

  /** Draws may change during composition, but a retired renderer cannot own the hit. */
  ownsCommentPlacementRenderer(placement: CommentPlacementFrame) {
    this.checkRenderer();
    // The map is replaced on every renderer loss, restore and replacement.
    return this.placements.has(placement);
  }

  retainCommentPlacement(placement: CommentPlacementFrame, comparison = false) {
    this.checkRenderer();
    const receipt = this.placements.get(placement);
    if (
      !receipt ||
      receipt.raster ||
      receipt.stamp !== this.renderedFrame ||
      this.pending
    )
      return;
    const admitted = this.admitted;
    try {
      if (
        comparison &&
        admitted?.frame === receipt.stamp &&
        admitted.matchesComparison
      ) {
        receipt.raster = admitted.copy();
        receipt.matchesComparison = admitted.matchesComparison;
      } else if (!comparison && this.displayedFrame === receipt.stamp) {
        receipt.raster = this.displayed?.();
      }
    } catch {
      // A placement can still have a text comment when pixels are unavailable.
    }
  }

  readCommentPlacementPhoto(
    placement: CommentPlacementFrame,
    selection: object,
  ) {
    this.checkRenderer();
    if (this.error) throw new Error(this.error);
    const receipt = this.placements.get(placement);
    const ordinary = this.connection?.readOrdinaryCommentScope?.(selection);
    const comparison =
      ordinary === false
        ? this.connection?.readCommentScope?.(selection)
        : undefined;
    if (
      this.pending ||
      !receipt?.raster ||
      !(ordinary
        ? !receipt.matchesComparison && ordinary()
        : comparison?.isCurrent() &&
          comparison.presentation &&
          receipt.matchesComparison?.(comparison.presentation))
    )
      throw new Error(
        "The scene frame from this comment placement is unavailable.",
      );
    return receipt.raster;
  }

  recordAdmittedCopy(
    frame?: PresentedSceneFrame,
    copy?: Capture,
    matchesComparison?: (presentation?: ScenePresentation) => boolean,
  ) {
    this.admitted =
      this.connection &&
      !this.failure &&
      frame &&
      copy &&
      frame === this.renderedFrame
        ? { frame, copy, matchesComparison }
        : undefined;
  }

  fail(error: string) {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.renderedFrame = undefined;
    this.displayed = undefined;
    this.admitted = undefined;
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

  async request(
    signal: AbortSignal,
    selection?: object,
    beforeComparison?: () => void,
  ): Promise<CapturedSceneFrame> {
    const readOrdinaryScope = this.connection?.readOrdinaryCommentScope;
    if (readOrdinaryScope) {
      const current = readOrdinaryScope(selection);
      if (current !== false) {
        this.checkRenderer();
        if (this.error) throw new Error(this.error);
        if (signal.aborted || this.pending || !current?.() || !this.displayed)
          throw new Error("The scene frame is not ready to capture.");
        // Read synchronously in the activation, without queuing a render or
        // changing the graph. The returned raster belongs to this draft.
        return this.displayed();
      }
    }
    const readScope = this.connection?.readCommentScope;
    const comment = readScope?.(selection);
    if (readScope && !comment)
      return Promise.reject(
        new Error("The scene comparison is not ready to capture."),
      );
    if (this.connection?.requiresTimelineCaptureGuard?.()) {
      this.checkRenderer();
      if (this.error) throw new Error(this.error);
      const admitted = this.admitted;
      if (
        signal.aborted ||
        this.pending ||
        !comment?.isCurrent() ||
        !comment.presentation ||
        !admitted?.matchesComparison?.(comment.presentation)
      )
        throw new Error("The selected comparison frame is not admitted.");
      const copied = admitted.copy();
      if (this.admitted !== admitted || !comment.isCurrent())
        throw new Error(retiredCommentFrame);
      return copied;
    }
    // Only the resolved comparison path may stop orbit before a future draw.
    // Recheck the same scope after any synchronous controls events it emits.
    if (comment && beforeComparison) {
      const connection = this.connection;
      this.checkRenderer();
      if (this.error || signal.aborted || this.pending || !comment.isCurrent())
        throw new Error(
          this.error ?? "The scene comparison is not ready to capture.",
        );
      beforeComparison();
      if (this.connection !== connection || !comment.isCurrent())
        throw new Error(retiredCommentFrame);
    }
    return this.queueCapture(
      signal,
      { requiresPresentation: false, comment },
      (capture) => capture(),
    );
  }

  async requestPresentedPixels(signal: AbortSignal) {
    this.checkRenderer();
    // This command targets the canonical graph (not the displayed comparison,
    // transient placement/transform, or manual Explode). Never substitute it
    // with an interactive raster or overwrite that raster with a canonical-only
    // draw while its old pick authority remains mounted.
    if (this.connection?.requiresTimelineCaptureGuard?.())
      throw new Error(this.error ?? canonicalTimelineCaptureUnavailable);
    return this.queueCapture(
      signal,
      { requiresPresentation: true },
      (capture, frame) => {
        if (!frame) throw new Error("The presented scene frame is not usable.");
        return { frame, pixels: capture().pixels };
      },
    );
  }

  /** Source-off capture can be queued before an active visibility read arrives. */
  rejectUnsafeTimelineRequest() {
    if (!this.pending || !this.connection?.requiresTimelineCaptureGuard?.())
      return false;
    this.pending.finish();
    return true;
  }

  private queueCapture<T>(
    signal: AbortSignal,
    target: ScenePixelRequest,
    read: (capture: Capture, frame?: PresentedSceneFrame) => T,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const connection = this.connection;
      if (!connection || this.error || signal.aborted || this.pending) {
        reject(
          new Error(this.error ?? "The scene frame is not ready to capture."),
        );
        return;
      }
      const abort = () => finish();
      const timer = setTimeout(abort, 4000);
      const finish = (capture?: Capture, frame?: PresentedSceneFrame) => {
        if (this.pending !== request) return;
        const retired = target.comment && !target.comment.isCurrent();
        this.pending = undefined;
        unsubscribe?.();
        this.captureObservers.forEach((notify) => notify());
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        try {
          if (retired || (target.comment && !target.comment.isCurrent()))
            throw new Error(retiredCommentFrame);
          if (!capture)
            throw new Error(this.error ?? "Could not capture the scene frame.");
          resolve(read(capture, frame));
        } catch (error) {
          reject(error);
        }
      };
      const request = { ...target, finish };
      this.pending = request;
      const unsubscribe = target.comment?.subscribe(() => {
        if (!target.comment?.isCurrent()) finish();
      });
      signal.addEventListener("abort", abort, { once: true });
      this.captureObservers.forEach((notify) => notify());
      if (this.pending === request && this.connection === connection)
        connection.invalidate();
    });
  }

  accept(capture: Capture) {
    if (this.pending?.requiresPresentation && !this.renderedFrame) return;
    this.pending?.finish(capture, this.renderedFrame);
  }
}
