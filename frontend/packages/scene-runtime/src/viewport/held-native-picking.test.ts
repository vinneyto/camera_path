import {
  connectViewportPickVisibility,
  createRenderPipelineEvents,
  setViewportPickPresentation,
} from "@camera-path/render-pipeline";
import type { RootStore, ThreeEvent } from "@react-three/fiber";
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { raycastSceneAtPointer } from "../interaction/raycast-scene-at-pointer";
import { raycastPlacementSurfaces } from "../picking/raycast-placement-surfaces";
import { captureViewportPickGeometry } from "./capture-viewport-pick-geometry";
import { viewportTimelinePlacements } from "./viewport-timeline-placements";

// Adapter fixture for Fiber's real DOM event handlers and capture append path.
// A native root supplies coordinates, real Three rays and the event target.
function fixture() {
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.z = 5;
  camera.updateMatrixWorld();
  const state = {
    scene,
    camera,
    pointer: new Vector2(),
    raycaster: new Raycaster(),
    size: { width: 100, height: 100 },
    internal: {
      interaction: [] as Mesh[],
      lastEvent: { current: null },
      initialHits: [],
      initialClick: [0, 0],
      hovered: new Map(),
      capturedMap: new Map(),
    },
  };
  const store = { getState: () => state } as unknown as RootStore;
  const events = createRenderPipelineEvents(store);
  Object.assign(state, { events });
  const downs: string[] = [];
  const ups: string[] = [];
  const clicks: string[] = [];
  const doubleClicks: string[] = [];
  const contextMenus: string[] = [];
  const target = { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() };
  function model(id: string, x: number, z: number, capture = false) {
    const root = new Group();
    const nested = new Group();
    const leaf = new Mesh(
      new BoxGeometry(0.7, 0.7, 0.7),
      new MeshBasicMaterial(),
    );
    root.position.set(x, 0, z);
    leaf.userData.sceneSurfacePickable = true;
    viewportTimelinePlacements.set(root, id);
    scene.add(root);
    root.add(nested);
    nested.add(leaf);
    Object.assign(leaf, {
      __r3f: {
        root: store,
        eventCount: 5,
        handlers: {
          onPointerDown(e: ThreeEvent<PointerEvent>) {
            downs.push(`${id}:${e.pointerId}`);
            if (capture)
              (e.target as unknown as typeof target).setPointerCapture(
                e.pointerId,
              );
          },
          onPointerUp(e: ThreeEvent<PointerEvent>) {
            ups.push(`${id}:${e.pointerId}`);
            if (capture)
              (e.target as unknown as typeof target).releasePointerCapture(
                e.pointerId,
              );
          },
          onClick() {
            clicks.push(id);
          },
          onDoubleClick() {
            doubleClicks.push(id);
          },
          onContextMenu() {
            contextMenus.push(id);
          },
        },
      },
    });
    state.internal.interaction.push(leaf);
    scene.updateMatrixWorld(true);
    return { root, nested, leaf };
  }
  function send(
    type: "pointerdown" | "pointerup" | "pointercancel" | "click",
    pointerId: number,
    offsetX: number,
  ) {
    const handlers = events.handlers!;
    const call = {
      pointerdown: handlers.onPointerDown,
      pointerup: handlers.onPointerUp,
      pointercancel: handlers.onPointerCancel,
      click: handlers.onClick,
    }[type];
    call({
      type,
      pointerId,
      target,
      offsetX,
      offsetY: 50,
      timeStamp: performance.now(),
    } as unknown as PointerEvent);
  }
  function present() {
    const geometry = captureViewportPickGeometry(scene);
    setViewportPickPresentation(scene, {
      camera,
      epoch: {},
      isCurrent: geometry.paintedModelsCurrent,
      includes: geometry.matches,
    });
    return geometry;
  }
  const clickLikeHits = {
    click: clicks,
    dblclick: doubleClicks,
    contextmenu: contextMenus,
  };
  function sendClickLike(
    type: keyof typeof clickLikeHits,
    offsetX: number,
    pointerId?: number,
  ) {
    const handlers = events.handlers!;
    const dispatch = {
      click: handlers.onClick,
      dblclick: handlers.onDoubleClick,
      contextmenu: handlers.onContextMenu,
    }[type];
    dispatch({
      type,
      offsetX,
      offsetY: 50,
      ...(pointerId === undefined ? {} : { pointerId }),
    } as unknown as MouseEvent);
  }
  return {
    scene,
    camera,
    state,
    events,
    model,
    send,
    present,
    downs,
    ups,
    clicks,
    doubleClicks,
    clickLikeHits,
    sendClickLike,
  };
}

describe("held native picks", () => {
  it("rejects rays behind a detached nested model path, even if its leaf and placement did not change", () => {
    const { scene, camera, model, send, present, ups } = fixture();
    const foreground = model("front", 0, 1);
    const rear = model("rear", 0, 0);
    const admitted = present();
    const raycaster = new Raycaster();
    const direct = () =>
      raycastSceneAtPointer(
        raycaster,
        { scene, camera },
        { left: 0, top: 0, width: 100, height: 100 } as DOMRect,
        { clientX: 50, clientY: 50 },
      );
    const surface = () => {
      raycaster.setFromCamera(new Vector2(), camera);
      return raycastPlacementSurfaces(scene, raycaster);
    };
    expect(admitted.paintedModelsCurrent()).toBe(true);
    expect(direct()[0]?.object).toBe(foreground.leaf);
    expect(surface()?.position[2]).toBeGreaterThan(1);
    send("pointerdown", 1, 50);
    send("pointerup", 1, 50);
    expect(ups).toEqual(["front:1", "rear:1"]);

    const matrix = foreground.leaf.matrixWorld.clone();
    const layers = foreground.leaf.layers.mask;
    foreground.root.remove(foreground.nested);
    foreground.root.add(new Group());
    expect(foreground.leaf.parent).toBe(foreground.nested);
    expect(foreground.leaf.matrixWorld.equals(matrix)).toBe(true);
    expect(foreground.leaf.layers.mask).toBe(layers);
    const observed = {
      current: admitted.paintedModelsCurrent(),
      rearDirect: direct()[0]?.object === rear.leaf,
      placementHit: !!surface(),
    };
    send("pointerdown", 1, 50);
    send("pointerup", 1, 50);
    expect({ ...observed, ups }).toEqual({
      current: false,
      rearDirect: false,
      placementHit: false,
      ups: ["front:1", "rear:1"],
    });

    expect(present().paintedModelsCurrent()).toBe(true);
    expect(direct()[0]?.object).toBe(rear.leaf);
    send("pointerdown", 1, 50);
    send("pointerup", 1, 50);
    expect(ups).toEqual(["front:1", "rear:1", "rear:1"]);
  });

  it("does not reauthorize A's captured release or click with B's newer press", () => {
    const { model, state, send, present, downs, ups, clicks } = fixture();
    model("A", -1, 0, true);
    model("B", 1, 0, true);
    present();
    send("pointerdown", 11, 33);
    expect(state.internal.capturedMap.has(11)).toBe(true);
    present();
    send("pointerdown", 22, 67);
    expect(downs).toEqual(["A:11", "B:22"]);
    send("pointerup", 11, 67);
    expect(ups).toEqual([]);
    expect(state.internal.capturedMap.has(11)).toBe(false);
    expect(state.internal.capturedMap.has(22)).toBe(true);
    send("click", 11, 67);
    expect(clicks).toEqual([]);
    send("pointerup", 22, 67);
    send("click", 22, 67);
    expect(ups).toEqual(["B:22"]);
    expect(clicks).toEqual(["B"]);
  });

  it.each([false, true])(
    "preserves simultaneous captured releases (presentation=%s)",
    (scoped) => {
      const { model, send, present, state, ups, clicks } = fixture();
      model("A", -1, 0, true);
      model("B", 1, 0, true);
      if (scoped) present();
      send("pointerdown", 11, 33);
      send("pointerdown", 22, 67);
      send("pointerup", 11, 50);
      expect(state.internal.capturedMap.has(22)).toBe(true);
      send("pointerup", 22, 50);
      expect(ups).toEqual(["A:11", "B:22"]);
      send("click", 22, 67);
      expect(clicks).toEqual(["B"]);
    },
  );

  it("cancels just one native contact and permits a fresh press reusing its id", () => {
    const { model, send, present, state, ups } = fixture();
    model("A", -1, 0, true);
    model("B", 1, 0, true);
    present();
    send("pointerdown", 11, 33);
    send("pointerdown", 22, 67);
    send("pointercancel", 11, 33);
    expect(state.internal.capturedMap.has(11)).toBe(false);
    expect(state.internal.capturedMap.has(22)).toBe(true);
    send("pointerup", 11, 33);
    expect(ups).toEqual([]);
    send("pointerdown", 11, 33);
    send("pointerup", 11, 50);
    send("pointerup", 22, 50);
    expect(ups).toEqual(["A:11", "B:22"]);
  });

  it("returns new presses to Fiber after source exit even when the visibility filter stays mounted", () => {
    const {
      scene,
      model,
      state,
      sendClickLike,
      send,
      present,
      ups,
      clicks,
      doubleClicks,
    } = fixture();
    const disconnect = connectViewportPickVisibility(scene);
    model("A", -1, 0, true);
    model("B", 1, 0, true);
    present();
    send("pointerdown", 11, 33);
    setViewportPickPresentation(scene, undefined);
    send("pointerup", 11, 33);
    expect(ups).toEqual([]);
    send("pointerdown", 11, 67);
    expect(state.internal.capturedMap.has(11)).toBe(true);
    send("pointerup", 11, 67);
    // Baseline hosts can pass a MouseEvent without a pointer identity.
    sendClickLike("click", 67);
    sendClickLike("dblclick", 67);
    expect(ups).toEqual(["B:11"]);
    expect(clicks).toEqual(["B"]);
    expect(doubleClicks).toEqual(["B"]);
    disconnect();
  });

  describe.each(["click", "dblclick", "contextmenu"] as const)(
    "Fiber click-like %s",
    (type) => {
      it.each([
        ["absent ID", undefined],
        ["invalid ID", -1],
        ["untracked ID", 99],
        ["retired ID", 11],
        ["fresh ID", 22],
      ] as const)("uses only native press hits after exit (%s)", (_, id) => {
        const {
          scene,
          model,
          send,
          present,
          ups,
          sendClickLike,
          clickLikeHits,
        } = fixture();
        model("A", -1, 0, true);
        model("B", 1, 0, true);
        present();
        send("pointerdown", 11, 33);
        setViewportPickPresentation(scene, undefined);
        send("pointerup", 11, 33);
        expect(ups).toEqual([]);
        const hits = clickLikeHits[type];
        sendClickLike(type, 33, id);
        const withoutFreshPress = hits.splice(0);

        send("pointerdown", 22, 67);
        send("pointerup", 22, 67);
        sendClickLike(type, 67, id);
        expect(ups).toEqual(["B:22"]);

        const native = fixture();
        native.model("native", -1, 0);
        native.send("pointerdown", 22, 33);
        native.send("pointerup", 22, 33);
        native.sendClickLike(type, 33, id);
        expect({
          withoutFreshPress,
          afterFreshPress: hits,
          neverOptedIn: native.clickLikeHits[type],
        }).toEqual({
          withoutFreshPress: [],
          afterFreshPress: id === 11 ? [] : ["B"],
          neverOptedIn: ["native"],
        });
      });
    },
  );

  it("Fiber click-like contextmenu uses its live identified press before release", () => {
    const { model, present, send, sendClickLike, clickLikeHits } = fixture();
    model("A", -1, 0);
    model("B", 1, 0);
    present();
    send("pointerdown", 11, 33);
    send("pointerdown", 22, 67);
    sendClickLike("contextmenu", 33, undefined);
    sendClickLike("contextmenu", 33, 99);
    expect(clickLikeHits.contextmenu).toEqual([]);
    sendClickLike("contextmenu", 33, 11);
    sendClickLike("contextmenu", 67, 22);
    expect(clickLikeHits.contextmenu).toEqual(["A", "B"]);
  });
});
