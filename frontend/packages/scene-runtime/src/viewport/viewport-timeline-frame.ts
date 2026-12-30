import {
  connectViewportPickVisibility,
  isViewportPickVisible,
  setViewportPickPresentation,
} from "@camera-path/render-pipeline";
import { createTimelineFrameRuntime } from "@camera-path/trajectory-math";
import { evaluateTimelineVisibility } from "@camera-path/trajectory-math/lib/evaluate-timeline-visibility";
import { sampleMeshGroupFadeIn } from "@camera-path/trajectory-math/lib/sample-mesh-group-fade-in";
import { sampleDirectionalDrop } from "@camera-path/trajectory-math/lib/sample-directional-drop";
import { evaluateGroupExplode } from "@camera-path/trajectory-math/lib/evaluate-group-explode";
import type {
  DropInTrack,
  ExplodeTrack,
  FadeInTrack,
  FadeOutTrack,
  SceneObject,
} from "@camera-path/types/api";
import type { TimelinePresentationSource } from "@camera-path/types/timeline-presentation";
import type {
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from "three";
import type {
  GaussianRenderingBackend,
  NativeVisibilityGate,
} from "../surface/model/gaussian-rendering-backend";
import { viewportTimelinePlacements } from "./viewport-timeline-placements";
import { captureViewportPickGeometry } from "./capture-viewport-pick-geometry";
import { publishTimelineBadges } from "./publish-timeline-badges";
import { withViewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";
import { resolveViewportTimelineVisibility } from "./resolve-viewport-timeline-visibility";

import { resolveAnnotationOpacity } from "./resolve-annotation-opacity";
import { resolveViewportOpacity } from "./resolve-viewport-opacity";
import {
  resolveViewportOffsets,
  type ViewportOffsets,
  type RadialDirections,
} from "./resolve-viewport-offsets";
import { ViewportObjectOffsets } from "./viewport-object-offsets";
import { ViewportMeshFade } from "./viewport-mesh-fade";

const evaluators = {
  visible: evaluateTimelineVisibility,
  radialSpreadMetres: (source: ViewportTimelineSource, seconds: number) =>
    source.explodeTracks?.flatMap((track) => {
      const sample = evaluateGroupExplode(track, seconds);
      return sample
        ? [
            {
              target: track.target,
              property: "radialSpreadMetres" as const,
              value: sample.spreadMetres,
            },
          ]
        : [];
    }),
  worldOffset: (source: ViewportTimelineSource, seconds: number) =>
    source.dropTracks?.flatMap((track) => {
      const sample = sampleDirectionalDrop(
        track,
        seconds,
        source.durationSeconds,
      );
      return sample ? [sample] : [];
    }),
  opacityFactor: (source: ViewportTimelineSource, seconds: number) =>
    source.fadeTracks?.flatMap((track) => {
      const sample = sampleMeshGroupFadeIn(
        track,
        seconds,
        source.durationSeconds,
      );
      return sample ? [sample] : [];
    }),
};

export type ViewportTimelineSource = TimelinePresentationSource &
  Readonly<{
    fadeTracks?: readonly FadeInTrack[];
    dropTracks?: readonly DropInTrack[];
    explodeTracks?: readonly ExplodeTrack[];
    radialDirections?: RadialDirections;
    annotationFades?: readonly (FadeInTrack | FadeOutTrack)[];
    durationSeconds?: number;
    objects: readonly Readonly<
      Pick<SceneObject, "id" | "parent_id" | "visible" | "group"> & {
        mesh?: boolean;
      }
    >[];
  }>;

type ViewportCamera = PerspectiveCamera | OrthographicCamera;
/** True means full admission; a reduced draw offers pixels, not authority. */
export type ViewportTimelineAdmission = false | true | "reduced";
const NATIVE_PREPARE_TIMEOUT_MS = 4000;

/** A successful canvas submission is the only publisher of this viewport's effect sample. */
export class ViewportTimelineFrame {
  private runtime = createTimelineFrameRuntime(evaluators);
  private readonly meshFade: ViewportMeshFade;
  private readonly objectOffsets: ViewportObjectOffsets;
  private native?: NativeVisibilityGate;
  private engaged = false;
  private hitSource?: ViewportTimelineSource;
  private hitLeases = new WeakMap<Object3D, object>();
  private pickGeometry?: ReturnType<typeof captureViewportPickGeometry>;
  private presentedOffsets?: ViewportOffsets;
  private pickValues?: ReadonlyMap<Object3D, boolean>;
  private canPick?: () => boolean;
  private pickRetired = false;
  private pickEpoch = {};
  private pending?: {
    source: ViewportTimelineSource | undefined;
    values: ReadonlyMap<Object3D, boolean>;
    offsets?: ViewportOffsets;
    deadline: number;
  };
  private message?: string;
  private nativeValues?: Map<Object3D, boolean>;
  private generation = 0;

  constructor(
    private readonly scene: Scene,
    private readonly backend: GaussianRenderingBackend,
    private readonly onPresentedOffsets?: (offsets?: ViewportOffsets) => void,
  ) {
    this.objectOffsets = new ViewportObjectOffsets(scene);
    this.meshFade = new ViewportMeshFade(backend);
  }

  readPresented = () => this.runtime.readPresented();
  needsAuthoredRestoration = () => this.engaged;

  connect() {
    const disconnect = connectViewportPickVisibility(this.scene);
    return () => {
      disconnect();
      this.reset();
    };
  }

  /** A hide or source replacement retires retained hit provenance, even if it later reappears. */
  captureHit = (object: Object3D) => {
    if (!this.pickCurrent() || !this.pickGeometry?.matches(object)) return;
    let root: Object3D | null = object;
    while (root && !viewportTimelinePlacements.has(root)) root = root.parent;
    const placementId = root && viewportTimelinePlacements.get(root);
    if (!root || placementId == null) return;
    const placement = root;
    const geometry = this.pickGeometry;
    const authorized = this.canPick;
    const source = this.hitSource;
    const lease = this.hitLeases.get(placement);
    if (!lease) return;
    return Object.assign(
      () =>
        this.pickCurrent() &&
        this.hitLeases.get(placement) === lease &&
        isViewportPickVisible(this.scene, object),
      {
        toAssembled: geometry.assembledTransform(placement),
        hasWorldOffset: this.presentedOffsets?.has(placementId) === true,
        retainsContact: () =>
          !!source &&
          this.hitSource?.revision === source.revision &&
          authorized?.() !== false &&
          geometry.retainsContact(object, placement),
      },
    );
  };

  submit({
    source,
    elapsedSeconds,
    camera,
    draw,
    canDraw,
    capture,
    canPick,
    allowReduced = true,
    requestFrame,
    report,
  }: {
    source: ViewportTimelineSource | undefined;
    /** A display-only hold reuses the admitted sample for this exact source. */
    elapsedSeconds: number | "last-presented";
    camera: ViewportCamera;
    draw: () => void;
    /** Must still own the default canvas immediately before and after the draw. */
    canDraw: (visibility?: ReadonlyMap<string, boolean>) => boolean;
    capture: boolean;
    /** A display-only draw, or a later hold, must not authorize this snapshot. */
    canPick?: () => boolean;
    allowReduced?: boolean;
    requestFrame?: () => void;
    report?: (message?: string) => void;
  }): ViewportTimelineAdmission {
    const retained = elapsedSeconds === "last-presented";
    if (
      source &&
      !retained &&
      (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0)
    )
      return false;
    const frame =
      source &&
      (retained
        ? this.runtime.readPresented()
        : this.runtime.prepare(source, elapsedSeconds));
    if (
      retained &&
      (capture || (source && (source !== this.hitSource || !frame)))
    )
      return false;
    const visibility =
      source && resolveViewportTimelineVisibility(source.objects, frame);
    const opacity =
      source && frame && resolveViewportOpacity(source.objects, frame);
    const annotationOpacity =
      source && frame
        ? resolveAnnotationOpacity(
            source.annotationFades,
            frame.elapsedSeconds,
            source.durationSeconds,
          )
        : undefined;
    for (const [id, factor] of [
      ...(opacity ?? []),
      ...(annotationOpacity ?? []),
    ]) {
      if (factor === 0) visibility?.set(id, false);
    }
    if (!canDraw(visibility)) return false;
    const generation = ++this.generation;
    const current = () => generation === this.generation && canDraw(visibility);
    if (!source && !this.engaged) {
      draw();
      return current();
    }
    this.engaged = true;
    const sameGeometry = !this.pickGeometry || this.pickCurrent();
    const retiring = !source && !capture;
    const applied = new Map<Object3D, boolean>();
    const original = new Map<Object3D, boolean>();
    const offsets =
      source && frame
        ? resolveViewportOffsets(source.objects, frame, source.radialDirections)
        : undefined;
    const motion = this.objectOffsets.prepare(offsets);
    let retainMotion = false;
    try {
      this.scene.traverse((object) => {
        const id = viewportTimelinePlacements.get(object);
        if (id === undefined) return;
        const visible = visibility?.get(id) ?? object.visible;
        applied.set(object, visible);
        if (visible === object.visible) return;
        original.set(object, object.visible);
        object.visible = visible;
      });
      // Before a key actually changes native visibility, preserve ordinary
      // renderer warmup and async asset attachment behavior.
      if ((original.size || offsets?.size) && !this.native)
        this.native = this.backend.beginViewportVisibility?.();
      if (
        this.pending?.source !== source ||
        !sameVisibility(this.pending?.values, applied) ||
        !sameOffsets(this.pending?.offsets, offsets)
      )
        this.pending = undefined;
      const expired =
        !!this.pending && performance.now() >= this.pending.deadline;
      let ready = false;
      try {
        ready =
          this.native?.ready(
            this.scene,
            camera,
            retiring || !sameGeometry,
            !expired || retiring,
            Boolean(offsets?.size),
          ) ?? true;
      } catch {
        this.status(
          report,
          "Timeline visibility could not prepare the native viewport.",
        );
      }
      if (!ready) {
        this.pending ??= {
          source,
          values: applied,
          offsets,
          deadline: performance.now() + NATIVE_PREPARE_TIMEOUT_MS,
        };
        if (source !== this.hitSource) this.retirePick();
        // An authored restoration can become ready after the deadline, even
        // in demand mode. A guarded successor must wait without drawing.
        if (retiring && current()) requestFrame?.();
        if (
          expired &&
          retiring &&
          allowReduced &&
          this.native?.drawWithoutGaussians &&
          current()
        ) {
          // A stuck renderer must not strand the old interactive frame forever.
          // Paint only authored non-splat scenery and fence picks until the
          // authored native membership can actually be drawn.
          this.native.drawWithoutGaussians(draw);
          if (!current()) return false;
          retainMotion = true;
          this.runtime = createTimelineFrameRuntime(evaluators);
          this.retirePick();
          setViewportPickPresentation(this.scene, {
            camera,
            epoch: this.pickEpoch,
            isCurrent: () => false,
            includes: () => false,
          });
          this.status(
            report,
            "Spark is still recovering. Splats and scene picking are paused until the authored view is ready.",
          );
          return "reduced";
        }
        if (expired)
          this.status(
            report,
            retiring
              ? "Spark is still recovering. The last frame remains displayed until the authored view is ready."
              : "Spark could not finish this visibility change. The last frame is still displayed; seek, change visibility, or exit to retry.",
          );
        return false;
      }
      this.pending = undefined;
      if (!current()) return false;
      // WebGPU's retained tile output must redraw on a visibility change, not
      // merely when the camera or graph happens to change.
      if (
        motion.changed ||
        (!this.native && !sameVisibility(this.nativeValues, applied))
      )
        this.backend.invalidate();
      const drawWithDependents = () =>
        withViewportTimelineVisibilityDependents(
          this.scene,
          visibility,
          () => this.meshFade.draw(this.scene, camera, opacity, draw),
          annotationOpacity,
        );
      if (this.native) this.native.draw(drawWithDependents);
      else drawWithDependents();
      if (!current()) return false;
      this.nativeValues = applied;
      // Screenshot fulfillment uses the existing real canvas capture path but
      // cannot retire, replace or publish the viewport's pick presentation.
      if (capture) return true;
      retainMotion = true;
      if (!frame) {
        this.reset();
        this.status(report);
        return true;
      }
      if (retained) {
        // The held display cannot publish a sample or a new pick snapshot.
        this.retirePick();
        this.status(report);
        return true;
      }
      if (!this.runtime.publishPresented(frame)) return false;
      if (!sameOffsets(this.presentedOffsets, offsets)) {
        this.presentedOffsets = offsets?.size ? offsets : undefined;
        this.onPresentedOffsets?.(this.presentedOffsets);
      }
      publishTimelineBadges(this.scene, visibility, annotationOpacity);
      const preserveGestures =
        source === this.hitSource &&
        sameGeometry &&
        !motion.changed &&
        !this.pickRetired &&
        sameVisibility(this.pickValues, applied);
      if (!preserveGestures) this.pickEpoch = {};
      const leases = new WeakMap<Object3D, object>();
      for (const [object, visible] of applied) {
        if (!visible) continue;
        const lease = this.hitLeases.get(object);
        // A Drop-in anywhere retires the shared pick epoch, but a contact
        // already admitted on unchanged geometry still owns its original hit.
        // Compare with the last submission so motion cannot revive an old lease.
        leases.set(
          object,
          lease &&
            source === this.hitSource &&
            (!motion.changed || this.pickGeometry?.matches(object))
            ? lease
            : {},
        );
      }
      this.hitLeases = leases;
      this.hitSource = source;
      this.pickGeometry = captureViewportPickGeometry(this.scene);
      this.pickValues = applied;
      this.canPick = canPick;
      this.pickRetired = false;
      const geometry = this.pickGeometry;
      const pickCamera = camera.clone();
      // Preserve the submitted world-space lens even if Fiber has moved its
      // live camera during a later blocked frame.
      pickCamera.matrixAutoUpdate = false;
      pickCamera.matrix.copy(camera.matrixWorld);
      setViewportPickPresentation(this.scene, {
        camera: pickCamera,
        epoch: this.pickEpoch,
        isCurrent: () => this.pickGeometry === geometry && this.pickCurrent(),
        includes: (object) =>
          this.pickGeometry === geometry &&
          !this.pickRetired &&
          this.canPick?.() !== false &&
          geometry.matches(object),
      });
      this.status(report);
      return true;
    } finally {
      if (!retainMotion && generation === this.generation) {
        motion.rollback();
        if (motion.changed) this.backend.invalidate();
      }
      for (const [object, visible] of original) object.visible = visible;
    }
  }

  reset() {
    publishTimelineBadges(this.scene);
    this.generation++;
    this.objectOffsets.reset();
    if (this.presentedOffsets) {
      this.presentedOffsets = undefined;
      this.onPresentedOffsets?.();
    }
    this.meshFade.dispose();
    this.native?.dispose();
    this.native = undefined;
    this.engaged = false;
    this.hitSource = undefined;
    this.retirePick();
    this.pickGeometry = undefined;
    this.pickValues = undefined;
    this.canPick = undefined;
    this.pending = undefined;
    this.nativeValues = undefined;
    this.runtime = createTimelineFrameRuntime(evaluators);
    setViewportPickPresentation(this.scene, undefined);
  }

  private status(report?: (message?: string) => void, message?: string) {
    if (this.message === message) return;
    this.message = message;
    report?.(message);
  }

  private pickCurrent = () => {
    if (this.pickRetired || !this.pickGeometry) return false;
    if (this.canPick?.() === false) {
      this.retirePick();
      return false;
    }
    this.scene.updateMatrixWorld(true);
    if (this.pickGeometry.paintedModelsCurrent()) return true;
    this.retirePick();
    return false;
  };

  private retirePick() {
    if (this.pickRetired) return;
    this.pickRetired = true;
    this.pickEpoch = {};
    this.hitLeases = new WeakMap();
  }
}

function sameVisibility(
  previous: ReadonlyMap<Object3D, boolean> | undefined,
  next: ReadonlyMap<Object3D, boolean>,
) {
  if (!previous || previous.size !== next.size) return false;
  for (const [object, visible] of next)
    if (previous.get(object) !== visible) return false;
  return true;
}

function sameOffsets(previous?: ViewportOffsets, next?: ViewportOffsets) {
  if (previous === next) return true;
  if ((previous?.size ?? 0) !== (next?.size ?? 0)) return false;
  for (const [id, offset] of next ?? []) {
    const prior = previous?.get(id);
    if (!prior || offset.some((value, index) => value !== prior[index]))
      return false;
  }
  return true;
}
