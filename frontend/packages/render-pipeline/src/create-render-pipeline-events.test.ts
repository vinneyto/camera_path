import type { RootState, RootStore } from "@react-three/fiber";
import { Group, PerspectiveCamera, Raycaster, Scene, Vector2 } from "three";
import { expect, it } from "vitest";
import { createRenderPipelineEvents } from "./create-render-pipeline-events";
import { setViewportPickPresentation } from "./viewport-pick-presentation";

it("does not forward a stale capture or finish a press on a replacement presented frame", () => {
  const scene = new Scene();
  const object = new Group();
  scene.add(object);
  const camera = new PerspectiveCamera();
  const raycaster = new Raycaster();
  const state = {
    scene,
    camera,
    raycaster,
    pointer: new Vector2(),
    size: { width: 100, height: 100 },
    internal: {
      initialHits: [object],
      capturedMap: new Map([
        [1, new Map([[object, { intersection: { object } }]])],
      ]),
    },
  };
  const store = { getState: () => state } as unknown as RootStore;
  const handlers = createRenderPipelineEvents(store);
  const mouse = (type: string) =>
    ({ type, pointerId: 1, offsetX: 50, offsetY: 50 }) as PointerEvent;
  const install = () =>
    setViewportPickPresentation(scene, {
      camera,
      epoch: {},
      isCurrent: () => true,
      includes: () => true,
    });
  install();
  handlers.compute(mouse("pointerdown"), state as unknown as RootState);
  expect(raycaster.camera).toBe(camera);
  install();
  handlers.compute(mouse("pointerup"), state as unknown as RootState);
  expect(raycaster.camera).toBeNull();
  expect(state.internal.capturedMap.size).toBe(0);
  expect(state.internal.initialHits).toEqual([object]);
  handlers.compute(mouse("pointerdown"), state as unknown as RootState);
  handlers.compute(mouse("pointerup"), state as unknown as RootState);
  expect(raycaster.camera).toBe(camera);
  setViewportPickPresentation(scene, undefined);
  handlers.compute(mouse("pointerdown"), state as unknown as RootState);
  handlers.compute(mouse("pointerup"), state as unknown as RootState);
  expect(raycaster.camera).toBe(camera);
});
