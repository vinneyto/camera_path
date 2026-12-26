// @vitest-environment happy-dom
import { Matrix4, PerspectiveCamera, Quaternion, Scene, Vector3 } from "three";
import { expect, it, vi } from "vitest";
import {
  HOVERABLE,
  SELECTABLE,
  RENDER_PIPELINE_OVERLAY_LAYER,
  configureInteractiveRaycasterLayers,
} from "@camera-path/render-pipeline";
import { createSceneWidget } from "./create-scene-widget";
import { readWidgetTransform } from "./read-widget-transform";
import { syncWidgetPose } from "./sync-widget-pose";
import { hasTransformChange } from "./has-transform-change";
import {
  Object3D,
  Mesh,
  BoxGeometry,
  MeshBasicMaterial,
  Raycaster,
} from "three";
import { raycastSceneAtPointer } from "./raycast-scene-at-pointer";
import { findInteractiveSceneObject } from "./find-interactive-scene-object";
import type { WidgetOptions } from "./widget-types";

it("keeps affine translation exact and rotates the authored world basis around its origin", () => {
  const parentRotation = new Quaternion().setFromAxisAngle(
    new Vector3(0, 0, 1),
    0.4,
  );
  const parentMatrix = new Matrix4().compose(
    new Vector3(6, -3, 5),
    parentRotation,
    new Vector3(2, 4, 3),
  );
  const local_matrix = [
    0.8, 0.35, -0, 0, 0.5, 0.9, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1,
  ];
  const pose = {
    parentMatrix,
    parentRotation,
    transform: {
      position: [1, 2, 3] as [number, number, number],
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      local_matrix,
    },
  };
  const proxy = new Object3D();
  syncWidgetPose(proxy, pose);
  const pivot = proxy.position.clone();
  const displacement = new Vector3(2, -3, 1);
  proxy.position.add(displacement);
  const translated = readWidgetTransform(proxy, pose, "position");
  expect(translated.local_matrix?.slice(0, 12)).toEqual(
    local_matrix.slice(0, 12),
  );
  const translatedOrigin = new Vector3(...translated.position).applyMatrix4(
    parentMatrix,
  );
  expect(
    translatedOrigin.distanceTo(pivot.clone().add(displacement)),
  ).toBeLessThan(1e-12);
  syncWidgetPose(proxy, pose);
  const delta = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.6);
  proxy.quaternion.premultiply(delta);
  const rotated = readWidgetTransform(proxy, pose, "rotation");
  expect(rotated.position).toEqual(pose.transform.position);
  expect(hasTransformChange(pose.transform, rotated)).toBe(true);
  const world = parentMatrix
    .clone()
    .multiply(new Matrix4().fromArray(local_matrix));
  const next = parentMatrix
    .clone()
    .multiply(new Matrix4().fromArray(rotated.local_matrix!));
  for (const point of [
    new Vector3(1, 0, 0),
    new Vector3(0, 1, 0),
    new Vector3(0, 0, 1),
  ]) {
    const expected = point
      .clone()
      .applyMatrix4(world)
      .sub(pivot)
      .applyQuaternion(delta)
      .add(pivot);
    expect(point.applyMatrix4(next).distanceTo(expected)).toBeLessThan(1e-12);
  }
});

function setup(mode: WidgetOptions["mode"] = "position") {
  const scene = new Scene();
  const camera = new PerspectiveCamera(50, 1, 0.01, 100);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
  canvas.setPointerCapture = vi.fn();
  canvas.releasePointerCapture = vi.fn();
  const orbit = { enabled: true };
  const callbacks = {
    onStart: vi.fn(),
    onChange: vi.fn(),
    onCommit: vi.fn(),
    onCancel: vi.fn(),
  };
  const initial: WidgetOptions = {
    enabled: true,
    mode,
    transform: {
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      scale: [1, 2, 1],
    },
    parentMatrix: new Matrix4(),
    parentRotation: new Quaternion(),
  };
  const widget = createSceneWidget({
    scene,
    camera,
    canvas,
    sceneObjectID: "model",
    initial,
    getOrbitControls: () => orbit,
    callbacks,
  });
  scene.updateMatrixWorld(true);
  return { scene, canvas, camera, orbit, callbacks, initial, widget };
}

it("uses the real gizmo plane for a world-axis drag, previews repeatedly and commits once", () => {
  const test = setup();
  const { widget, callbacks, orbit } = test;
  try {
    expect(widget.helper.layers.isEnabled(SELECTABLE)).toBe(true);
    expect(widget.helper.layers.isEnabled(HOVERABLE)).toBe(true);
    expect(widget.helper.layers.isEnabled(RENDER_PIPELINE_OVERLAY_LAYER)).toBe(
      true,
    );
    expect(widget.helper.userData.sceneObjectID).toBe("model");
    widget.controls.axis = "X";
    widget.controls.pointerDown({ x: 0.1, y: 0, button: 0 } as PointerEvent);
    expect(callbacks.onStart).toHaveBeenCalledOnce();
    expect(orbit.enabled).toBe(false);
    for (const x of [0.2, 0.3, 0.4])
      widget.controls.pointerMove({ x, y: 0, button: -1 } as PointerEvent);
    expect(callbacks.onCommit).not.toHaveBeenCalled();
    const changed = callbacks.onChange.mock.calls.at(-1)![0];
    expect(changed.position[0]).toBeGreaterThan(0);
    expect(changed.position.slice(1)).toEqual([0, 0]);
    expect(changed.scale).toEqual([1, 2, 1]);
    widget.controls.pointerUp({ x: 0.4, y: 0, button: 0 } as PointerEvent);
    expect(callbacks.onCommit).toHaveBeenCalledExactlyOnceWith(changed);
    expect(orbit.enabled).toBe(true);
  } finally {
    widget.dispose();
  }
  expect(test.scene.children).toHaveLength(0);
});

it.each(["Escape", "pointercancel", "blur", "dispose", "mode"])(
  "cancels %s without a commit and restores camera controls",
  (reason) => {
    const { widget, callbacks, orbit, canvas, initial } = setup();
    widget.controls.axis = "X";
    widget.controls.pointerDown({ x: 0.1, y: 0, button: 0 } as PointerEvent);
    widget.controls.pointerMove({ x: 0.3, y: 0, button: -1 } as PointerEvent);
    if (reason === "Escape")
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    if (reason === "blur") window.dispatchEvent(new Event("blur"));
    if (reason === "pointercancel")
      canvas.dispatchEvent(new PointerEvent("pointercancel"));
    if (reason === "dispose") widget.dispose();
    if (reason === "mode") widget.update({ ...initial, mode: "rotation" });
    expect(callbacks.onCancel).toHaveBeenCalledOnce();
    expect(callbacks.onCommit).not.toHaveBeenCalled();
    expect(orbit.enabled).toBe(true);
    expect(widget.proxy.position.toArray()).toEqual([0, 0, 0]);
    widget.dispose();
  },
);

it("converts world displacement exactly through a scaled/rotated parent and rotates local quaternion without changing position or scale", () => {
  const parentRotation = new Quaternion().setFromAxisAngle(
    new Vector3(0, 0, 1),
    Math.PI / 2,
  );
  const parentMatrix = new Matrix4().compose(
    new Vector3(10, 0, 0),
    parentRotation,
    new Vector3(2, 3, 4),
  );
  const pose = {
    parentMatrix,
    parentRotation,
    transform: {
      position: [1, 2, 3] as [number, number, number],
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      scale: [1, 2, 1] as [number, number, number],
    },
  };
  const proxy = new Object3D();
  syncWidgetPose(proxy, pose);
  const original = proxy.position.clone();
  proxy.position.add(new Vector3(3, 0, 0));
  const translated = readWidgetTransform(proxy, pose, "position");
  const actualWorld = new Vector3(...translated.position).applyMatrix4(
    parentMatrix,
  );
  expect(
    actualWorld.distanceTo(original.clone().add(new Vector3(3, 0, 0))),
  ).toBeLessThan(1e-8);
  expect(translated.quaternion).toEqual([0, 0, 0, 1]);
  syncWidgetPose(proxy, pose);
  const localDelta = new Quaternion().setFromAxisAngle(
    new Vector3(1, 0, 0),
    Math.PI / 4,
  );
  proxy.quaternion.multiply(localDelta);
  const rotated = readWidgetTransform(proxy, pose, "rotation");
  expect(
    new Quaternion(...rotated.quaternion).angleTo(localDelta),
  ).toBeLessThan(1e-7);
  expect(rotated.position).toEqual(pose.transform.position);
  expect(rotated.scale).toEqual(pose.transform.scale);
});

it.each(["position", "rotation"] as const)(
  "keeps empty space and another object pickable while the %s widget is idle",
  (mode) => {
    const { widget, scene, camera, canvas } = setup(mode);
    const other = new Mesh(
      new BoxGeometry(0.4, 0.4, 0.4),
      new MeshBasicMaterial(),
    );
    other.position.set(1.4, 0, -1);
    other.layers.enable(SELECTABLE);
    other.userData.sceneObjectID = "other";
    scene.add(other);
    const raycaster = new Raycaster();
    configureInteractiveRaycasterLayers(raycaster);
    function pick(point: Vector3) {
      const projected = point.project(camera);
      return (
        findInteractiveSceneObject(
          raycastSceneAtPointer(
            raycaster,
            { scene, camera },
            canvas.getBoundingClientRect(),
            {
              clientX: (projected.x + 1) * 200,
              clientY: (1 - projected.y) * 200,
            },
          ),
          SELECTABLE,
        )?.userData.sceneObjectID ?? null
      );
    }
    try {
      // The invisible TransformControls plane spans the scene at z=0. Neither
      // empty background nor a model behind that plane may select its owner.
      expect.soft(pick(new Vector3(-1.7, -1.4, -1))).toBeNull();
      expect(pick(other.position.clone())).toBe("other");
    } finally {
      widget.dispose();
      scene.remove(other);
      other.geometry.dispose();
      other.material.dispose();
    }
  },
);
