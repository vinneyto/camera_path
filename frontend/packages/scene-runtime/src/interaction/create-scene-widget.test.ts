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
import type { WidgetCallbacks, WidgetOptions } from "./widget-types";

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

function setup(mode: WidgetOptions["mode"] = "position", id = "model") {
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
    onChange: vi.fn<WidgetCallbacks["onChange"]>(),
    onCommit: vi.fn<WidgetCallbacks["onCommit"]>(),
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
    sceneObjectID: id,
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

it("converts displacement through a scaled/rotated parent without promoting TRS", () => {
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
  expect(translated.local_matrix).toBeUndefined();
});

it.each(["nonuniform", "uniform"] as const)(
  "cancels a sub-dead-zone rotation without promoting TRS: %s parent",
  (kind) => {
    const { initial, widget, callbacks, scene, orbit } = setup("rotation");
    try {
      const parentRotation = new Quaternion().setFromAxisAngle(
        new Vector3(0, 0, 1),
        0.4,
      );
      const parentMatrix = new Matrix4().compose(
        new Vector3(),
        parentRotation,
        kind === "nonuniform" ? new Vector3(2, 1, 1) : new Vector3(2, 2, 2),
      );
      widget.update({ ...initial, parentMatrix, parentRotation });
      scene.updateMatrixWorld(true);
      const start = widget.proxy.quaternion.clone();
      widget.controls.axis = "Z";
      const angle = 0.0001;
      const x = 0.25 * Math.cos(angle);
      const y = 0.25 * Math.sin(angle);
      widget.controls.pointerDown({ x: 0.25, y: 0, button: 0 } as PointerEvent);
      widget.controls.pointerMove({ x, y, button: -1 } as PointerEvent);
      expect(widget.proxy.quaternion.angleTo(start)).toBeCloseTo(angle, 9);
      widget.controls.pointerUp({ x, y, button: 0 } as PointerEvent);

      expect.soft(callbacks.onCancel).toHaveBeenCalledOnce();
      expect.soft(callbacks.onCommit).not.toHaveBeenCalled();
      expect(callbacks.onChange).toHaveBeenCalledOnce();
      expect
        .soft(callbacks.onChange.mock.calls[0][0].local_matrix)
        .toBeUndefined();
      expect(widget.proxy.quaternion.angleTo(start)).toBeLessThan(1e-7);
      expect(orbit.enabled).toBe(true);
    } finally {
      widget.dispose();
    }
  },
);

it.each(["trs", "affine", "uniform"] as const)(
  "rotates the full world basis using real TransformControls: %s",
  (kind) => {
    const { initial, widget, callbacks, scene, camera } = setup(
      "rotation",
      "nested-group",
    );
    try {
      const parentRotation = new Quaternion().setFromAxisAngle(
        new Vector3(0, 0, 1),
        0.4,
      );
      const parentMatrix = new Matrix4().compose(
        new Vector3(0.1, 0.2, 0.3),
        parentRotation,
        kind === "uniform" ? new Vector3(2, 2, 2) : new Vector3(2, 1, 1),
      );
      const authored =
        kind === "affine"
          ? [1, 0.3, 0, 0, 0.25, 2, 0, 0, 0, 0, -1, 0, 1, 2, 3, 1]
          : undefined;
      const transform: WidgetOptions["transform"] = {
        ...initial.transform,
        position: [1, 2, 3],
        local_matrix: authored,
      };
      function local(value: WidgetOptions["transform"]) {
        return value.local_matrix
          ? new Matrix4().fromArray(value.local_matrix)
          : new Matrix4().compose(
              new Vector3(...value.position),
              new Quaternion(...value.quaternion),
              new Vector3(...value.scale),
            );
      }
      const world = parentMatrix.clone().multiply(local(transform));
      const pivot = new Vector3().setFromMatrixPosition(world);
      camera.position.copy(pivot).add(new Vector3(0, 0, 5));
      camera.lookAt(pivot);
      camera.updateMatrixWorld(true);
      widget.update({ ...initial, transform, parentMatrix, parentRotation });
      scene.updateMatrixWorld(true);
      const before = widget.proxy.quaternion.clone();
      expect
        .soft(
          new Vector3(1, 0, 0)
            .applyQuaternion(before)
            .distanceTo(
              new Vector3().setFromMatrixColumn(world, 0).normalize(),
            ),
        )
        .toBeLessThan(1e-12);
      widget.controls.axis = "Z";
      widget.controls.setRotationSnap(Math.PI / 2);
      widget.controls.pointerDown({ x: 0.25, y: 0, button: 0 } as PointerEvent);
      widget.controls.pointerMove({
        x: 0.25,
        y: 0,
        button: -1,
      } as PointerEvent);
      widget.controls.pointerUp({ x: 0.25, y: 0, button: 0 } as PointerEvent);
      expect(callbacks.onCancel).toHaveBeenCalledOnce();
      expect(callbacks.onCommit).not.toHaveBeenCalled();
      widget.controls.axis = "Z";
      widget.controls.pointerDown({ x: 0.25, y: 0, button: 0 } as PointerEvent);
      widget.controls.pointerMove({
        x: 0,
        y: 0.25,
        button: -1,
      } as PointerEvent);
      widget.controls.pointerUp({ x: 0, y: 0.25, button: 0 } as PointerEvent);
      expect(callbacks.onCommit).toHaveBeenCalledOnce();
      const saved = callbacks.onCommit.mock.calls[0][0];
      expect(saved).toEqual(callbacks.onChange.mock.calls.at(-1)![0]);
      expect(saved.position).toEqual(transform.position);
      const next = parentMatrix.clone().multiply(local(saved));
      const worldTurn = new Matrix4().makeRotationZ(Math.PI / 2);
      const expected = worldTurn.multiply(world).setPosition(pivot);
      expect(new Vector3().setFromMatrixColumn(next, 0).length()).toBeCloseTo(
        new Vector3().setFromMatrixColumn(world, 0).length(),
        12,
      );
      for (const [index, value] of next.elements.entries())
        expect(value).toBeCloseTo(expected.elements[index], 12);
      expect(Boolean(saved.local_matrix)).toBe(kind !== "uniform");
      if (saved.local_matrix)
        expect(saved.quaternion).toEqual(transform.quaternion);
      // The persisted affine row has only a new matrix; its legacy TRS
      // fields are unchanged. Retire the draft, then apply an independent list row.
      widget.update({
        ...initial,
        transform,
        parentMatrix,
        parentRotation,
        enabled: false,
      });
      const fresh: typeof transform = saved.local_matrix
        ? { ...transform, local_matrix: [...saved.local_matrix] }
        : { ...transform, quaternion: [...saved.quaternion] };
      widget.update({
        ...initial,
        transform: fresh,
        parentMatrix,
        parentRotation,
      });
      scene.updateMatrixWorld(true);
      const after = before
        .clone()
        .premultiply(
          new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2),
        );
      expect.soft(widget.proxy.quaternion.angleTo(after)).toBeLessThan(1e-7);
      expect(widget.proxy.position.distanceTo(pivot)).toBeLessThan(1e-12);
      expect(widget.controls.space).toBe("local");

      // Drag tangentially to the expected, now-rotated local X axis.
      const worldX = new Vector3(1, 0, 0).applyQuaternion(after);
      const eye = worldX
        .clone()
        .add(new Vector3(0, 0, 1))
        .normalize();
      camera.position.copy(pivot).addScaledVector(eye, 5);
      camera.lookAt(pivot);
      camera.updateMatrixWorld(true);
      scene.updateMatrixWorld(true);
      const tangent = worldX.clone().cross(eye).normalize();
      const start = pivot.clone().addScaledVector(tangent, 0.2).project(camera);
      const end = pivot.clone().addScaledVector(tangent, 0.6).project(camera);
      widget.controls.axis = "X";
      widget.controls.pointerDown({
        x: start.x,
        y: start.y,
        button: 0,
      } as PointerEvent);
      widget.controls.pointerMove({
        x: end.x,
        y: end.y,
        button: -1,
      } as PointerEvent);
      widget.controls.pointerUp({
        x: end.x,
        y: end.y,
        button: 0,
      } as PointerEvent);
      expect(callbacks.onCommit).toHaveBeenCalledTimes(2);
      const second = callbacks.onCommit.mock.calls[1][0];
      const secondWorld = parentMatrix.clone().multiply(local(second));
      const expectedSecond = new Matrix4()
        .makeRotationAxis(worldX, Math.PI / 2)
        .multiply(expected)
        .setPosition(pivot);
      for (const [index, value] of secondWorld.elements.entries())
        expect(value).toBeCloseTo(expectedSecond.elements[index], 12);
      if (authored)
        expect(authored).toEqual([
          1, 0.3, 0, 0, 0.25, 2, 0, 0, 0, 0, -1, 0, 1, 2, 3, 1,
        ]);
    } finally {
      widget.dispose();
    }
  },
);

it("keeps TRS when rotating about an axis that commutes with the parent scale", () => {
  const { initial, widget } = setup("rotation");
  try {
    const pose = {
      ...initial,
      parentMatrix: new Matrix4().makeScale(2, 1, 1),
    };
    syncWidgetPose(widget.proxy, pose);
    const delta = new Quaternion().setFromAxisAngle(
      new Vector3(1, 0, 0),
      Math.PI / 4,
    );
    widget.proxy.quaternion.multiply(delta);
    const rotated = readWidgetTransform(widget.proxy, pose, "rotation");
    expect(rotated.local_matrix).toBeUndefined();
    expect(new Quaternion(...rotated.quaternion).angleTo(delta)).toBeLessThan(
      1e-7,
    );
  } finally {
    widget.dispose();
  }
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
