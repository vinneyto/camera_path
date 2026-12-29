import { events, type RootState, type RootStore } from "@react-three/fiber";
import { sortRenderPipelineIntersections } from "./sort-render-pipeline-intersections";
import {
  isViewportPickVisible,
  readViewportPickPresentation,
  usesViewportPickVisibility,
} from "./viewport-pick-presentation";

// A native click may follow pointerup. Keep its per-pointer proof briefly;
// neither a click of unknown origin nor Fiber's global last press can replace it.
const CLICK_TAIL_MS = 1000;
type Press = {
  epoch: object | undefined;
  retired: boolean;
  expires?: number;
  hits?: RootState["internal"]["initialHits"];
  point?: RootState["internal"]["initialClick"];
};

export function createRenderPipelineEvents(store: RootStore) {
  const fiberEvents = events(store);
  const handlers = fiberEvents.handlers!;
  const presses = new Map<number, Press>();
  let replayingMove = false;
  let initialHitsFromPresentation = false;

  function finish(id: number, press: Press, retired = false) {
    press.retired ||= retired;
    press.expires = performance.now() + CLICK_TAIL_MS;
    store.getState().internal.capturedMap.delete(id);
  }

  function click(event: Event, dispatch: EventListener, needsRelease: boolean) {
    const state = store.getState();
    const id = pointerId(event);
    const press = id === undefined ? undefined : presses.get(id);
    const frame = readViewportPickPresentation(state.scene);
    if (!press && !frame) {
      // Fiber's click, dblclick and contextmenu all fall back to global
      // initialHits here. After exit only a fresh native down can replace
      // those retired presentation hits, regardless of the incoming ID.
      if (initialHitsFromPresentation) return;
      return dispatch(event);
    }
    if (
      !press ||
      press.retired ||
      press.epoch !== frame?.epoch ||
      frame?.isCurrent() === false ||
      (needsRelease && press.expires === undefined) ||
      (press.expires !== undefined && press.expires < performance.now()) ||
      !press.point ||
      !press.hits
    )
      return;
    // Fiber's click delta and initial hits are global. Bind both for this
    // dispatch only, so A cannot use B's press or disturb B's later click.
    const previousHits = state.internal.initialHits;
    const previousPoint = state.internal.initialClick;
    state.internal.initialHits = press.hits;
    state.internal.initialClick = press.point;
    try {
      dispatch(event);
    } finally {
      if (state.internal.initialHits === press.hits)
        state.internal.initialHits = previousHits;
      if (state.internal.initialClick === press.point)
        state.internal.initialClick = previousPoint;
    }
  }

  return {
    ...fiberEvents,
    handlers: {
      ...handlers,
      onPointerDown(event: Event) {
        handlers.onPointerDown(event);
        const id = pointerId(event);
        const press = id === undefined ? undefined : presses.get(id);
        if (press) {
          const { internal } = store.getState();
          press.hits = internal.initialHits;
          press.point = internal.initialClick;
        }
      },
      onPointerUp(event: Event) {
        const id = pointerId(event);
        const press = id === undefined ? undefined : presses.get(id);
        try {
          handlers.onPointerUp(event);
        } finally {
          if (id !== undefined && press && presses.get(id) === press)
            finish(id, press);
        }
      },
      onPointerMove(event: Event) {
        // Fiber update() replays the last native event as a move, even if its
        // original type was pointerdown. Replays must not acquire authority.
        const wasReplaying = replayingMove;
        replayingMove = true;
        try {
          handlers.onPointerMove(event);
        } finally {
          replayingMove = wasReplaying;
        }
      },
      onPointerCancel(event: Event) {
        const id = pointerId(event);
        const press = id === undefined ? undefined : presses.get(id);
        if (id !== undefined && press) finish(id, press, true);
        handlers.onPointerCancel(event);
      },
      onPointerLeave(event: Event) {
        const id = pointerId(event);
        const press = id === undefined ? undefined : presses.get(id);
        if (
          id !== undefined &&
          press &&
          press.expires === undefined &&
          !store.getState().internal.capturedMap.has(id)
        )
          finish(id, press, true);
        handlers.onPointerLeave(event);
      },
      onLostPointerCapture(event: Event) {
        const id = pointerId(event);
        const press = id === undefined ? undefined : presses.get(id);
        if (id === undefined || !press)
          return handlers.onLostPointerCapture(event);
        const { capturedMap } = store.getState().internal;
        const captures = capturedMap.get(id);
        // Respect Fiber's up-before-loss ordering. A queued loss must not
        // delete a fresh capture that happens to reuse the pointer id.
        requestAnimationFrame(() => {
          if (
            presses.get(id) === press &&
            press.expires === undefined &&
            capturedMap.get(id) === captures
          )
            finish(id, press, true);
        });
      },
      onClick: (event: Event) => click(event, handlers.onClick, true),
      onDoubleClick: (event: Event) =>
        click(event, handlers.onDoubleClick, true),
      onContextMenu: (event: Event) =>
        click(event, handlers.onContextMenu, false),
    },
    disconnect() {
      const { capturedMap } = store.getState().internal;
      for (const id of presses.keys()) capturedMap.delete(id);
      presses.clear();
      fiberEvents.disconnect?.();
    },
    compute: (...args: Parameters<NonNullable<typeof fiberEvents.compute>>) => {
      fiberEvents.compute?.(...args);
      const [event, state] = args;
      const frame = readViewportPickPresentation(state.scene);
      const id = pointerId(event);
      let press = id === undefined ? undefined : presses.get(id);
      const kind = replayingMove ? "pointermove" : event.type;
      // Fiber replaces its global initialHits immediately after a real down.
      if (kind === "pointerdown") initialHitsFromPresentation = !!frame;
      // The visibility filter can stay mounted after source exit. With no
      // admitted pick frame, a new press is entirely native again.
      if (!frame && kind === "pointerdown") {
        if (id !== undefined && press) {
          presses.delete(id);
          state.internal.capturedMap.delete(id);
        }
        return;
      }
      if (!frame && !press) return;
      const valid = frame?.isCurrent() ?? true;
      if (id !== undefined && kind === "pointerdown") {
        const now = performance.now();
        for (const [pointer, entry] of presses)
          if (entry.expires !== undefined && entry.expires < now)
            presses.delete(pointer);
        // Don't inherit capture data from a previous lifetime of this id.
        if (press) state.internal.capturedMap.delete(id);
        presses.set(id, (press = { epoch: frame?.epoch, retired: !valid }));
      }
      if (press && (!valid || press.epoch !== frame?.epoch))
        press.retired = true;
      // Fiber appends captured intersections *after* filter(). An unverified
      // or retired press must lose only its own captures before intersection.
      if (id !== undefined) {
        const captures = state.internal.capturedMap.get(id);
        if (captures) {
          for (const [object, { intersection }] of captures) {
            if (
              press &&
              (!isViewportPickVisible(state.scene, object) ||
                !isViewportPickVisible(state.scene, intersection.object))
            )
              press.retired = true;
          }
          if (!press || press.retired) state.internal.capturedMap.delete(id);
        }
      }
      const retiredRelease =
        kind === "pointerup" &&
        (!press || press.retired || press.expires !== undefined);
      const retiredDrag =
        kind === "pointermove" && press?.retired && press.expires === undefined;
      if (!valid || retiredRelease || retiredDrag) {
        // Fiber's null sentinel skips native intersection for this event layer.
        const eventRaycaster: { camera: typeof state.raycaster.camera | null } =
          state.raycaster;
        eventRaycaster.camera = null;
      } else if (frame)
        state.raycaster.setFromCamera(state.pointer, frame.camera);
    },
    filter: (
      hits: Parameters<typeof sortRenderPipelineIntersections>[0],
      { scene }: ReturnType<RootStore["getState"]>,
    ) =>
      readViewportPickPresentation(scene)?.isCurrent() === false
        ? []
        : sortRenderPipelineIntersections(
            usesViewportPickVisibility(scene)
              ? hits.filter(({ object }) =>
                  isViewportPickVisible(scene, object),
                )
              : hits,
          ),
  };
}

function pointerId(event: Event) {
  return "pointerId" in event && typeof event.pointerId === "number"
    ? event.pointerId
    : undefined;
}
