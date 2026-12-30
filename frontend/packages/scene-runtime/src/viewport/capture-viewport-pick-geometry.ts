import type { Vec3 } from "@camera-path/types/project";
import {
  Matrix4,
  Vector3,
  Object3D,
  type BufferGeometry,
  type Material,
} from "three";
import {
  viewportTimelineContactBases,
  viewportTimelinePlacements,
} from "./viewport-timeline-placements";

// Snapshot the native graph bound to the draw. No saved transforms, mesh data or
// DOM handlers are rewritten. The raycaster may use live objects only while
// they are still the objects whose geometry was submitted.
export function captureViewportPickGeometry(scene: Object3D) {
  scene.updateMatrixWorld(true);
  const nodes = new WeakMap<Object3D, Binding>();
  const paintedModels = new Set<Object3D>();
  function capture(
    object: Object3D,
    visible: boolean,
    placement: string | undefined,
  ) {
    visible &&= object.visible;
    const id = viewportTimelinePlacements.get(object);
    placement = id ?? placement;
    const binding = readBinding(object);
    nodes.set(object, binding);
    if (
      visible &&
      placement !== undefined &&
      (id !== undefined || object.raycast !== Object3D.prototype.raycast)
    ) {
      paintedModels.add(object);
    }
    for (const child of object.children) capture(child, visible, placement);
  }
  capture(scene, true, undefined);

  function matches(object: Object3D, binding: Binding) {
    return (
      object.parent === binding.parent &&
      object.layers.mask === binding.layers &&
      viewportTimelinePlacements.get(object) === binding.placement &&
      object.raycast === binding.raycast &&
      object.userData.sceneObjectID === binding.objectId &&
      object.userData.sceneSelectionId === binding.selectionId &&
      !!object.userData.sceneSurfacePickable === binding.surface &&
      (binding.placement !== undefined || object.visible === binding.visible) &&
      object.matrixWorld.equals(binding.matrix) &&
      sameBasis(object, binding) &&
      matchesGeometry(object, binding)
    );
  }
  function matchesPath(object: Object3D, verified?: Set<Object3D>) {
    const path = [];
    for (let cursor: Object3D | null = object; cursor; cursor = cursor.parent) {
      if (!verified?.has(cursor)) {
        const binding = nodes.get(cursor);
        if (!binding?.visible || !matches(cursor, binding)) return false;
        if (verified) path.push(cursor);
      }
      if (cursor === scene || verified?.has(cursor)) {
        for (const node of path) verified?.add(node);
        return true;
      }
    }
    return false;
  }
  return {
    matches: (object: Object3D) => matchesPath(object),
    retainsContact(object: Object3D, placement: Object3D) {
      // Opening the composer can disable pointer eligibility and a seek can
      // change world matrices. Keep checking the exact canonical surface.
      for (
        let cursor: Object3D | null = object;
        cursor;
        cursor = cursor.parent
      ) {
        const binding = nodes.get(cursor);
        if (
          !binding ||
          cursor.parent !== binding.parent ||
          viewportTimelinePlacements.get(cursor) !== binding.placement ||
          !matchesGeometry(cursor, binding, false)
        )
          return false;
        if (cursor === placement) return sameBasis(cursor, binding);
        if (!cursor.matrix.equals(binding.localMatrix)) return false;
      }
      return false;
    },
    assembledTransform(placement: Object3D) {
      const binding = nodes.get(placement);
      if (!binding?.contactBasis || !binding.matrix.determinant()) return;
      const transform = binding.contactBasis
        .clone()
        .multiply(binding.matrix.clone().invert());
      return (point: Vec3): Vec3 =>
        new Vector3(...point).applyMatrix4(transform).toArray();
    },
    // Do not ray through missing/moved old foreground to another live part.
    // Without the old geometry it is unsafe to infer which pixels it occluded.
    paintedModelsCurrent() {
      const verified = new Set<Object3D>();
      for (const object of paintedModels) {
        if (!matchesPath(object, verified)) return false;
      }
      return true;
    },
  };
}

type GeometricObject = Object3D & {
  geometry?: BufferGeometry;
  material?: Material | Material[];
  morphTargetInfluences?: number[];
  instanceMatrix?: { version: number };
  count?: number;
  raycastable?: boolean;
};

function readBinding(object: GeometricObject) {
  return {
    parent: object.parent,
    visible: object.visible,
    layers: object.layers.mask,
    placement: viewportTimelinePlacements.get(object),
    raycast: object.raycast,
    objectId: object.userData.sceneObjectID as unknown,
    selectionId: object.userData.sceneSelectionId as unknown,
    surface: !!object.userData.sceneSurfacePickable,
    matrix: new Matrix4().copy(object.matrixWorld),
    localMatrix: object.matrix.clone(),
    contactBasis: viewportTimelineContactBases.get(object)?.clone(),
    geometry: object.geometry,
    position: object.geometry?.attributes.position,
    positionVersion: attributeVersion(object.geometry?.attributes.position),
    index: object.geometry?.index,
    indexVersion: object.geometry?.index?.version,
    material: object.material,
    morph: object.morphTargetInfluences?.slice(),
    instanceVersion: object.instanceMatrix?.version,
    count: object.count,
    raycastable: object.raycastable,
  };
}

type Binding = ReturnType<typeof readBinding>;

function sameBasis(object: Object3D, binding: Binding) {
  const basis = viewportTimelineContactBases.get(object);
  return basis
    ? !!binding.contactBasis && basis.equals(binding.contactBasis)
    : !binding.contactBasis;
}

function matchesGeometry(
  object: GeometricObject,
  binding: Binding,
  checkPointerEligibility = true,
) {
  return (
    object.geometry === binding.geometry &&
    object.geometry?.index === binding.index &&
    object.geometry?.index?.version === binding.indexVersion &&
    object.geometry?.attributes.position === binding.position &&
    attributeVersion(object.geometry?.attributes.position) ===
      binding.positionVersion &&
    object.material === binding.material &&
    object.instanceMatrix?.version === binding.instanceVersion &&
    object.count === binding.count &&
    (!checkPointerEligibility || object.raycastable === binding.raycastable) &&
    object.morphTargetInfluences?.length === binding.morph?.length &&
    (binding.morph?.every(
      (weight, index) => object.morphTargetInfluences?.[index] === weight,
    ) ??
      true)
  );
}

function attributeVersion(
  attribute: BufferGeometry["attributes"][string] | undefined,
) {
  if (!attribute) return;
  return "data" in attribute ? attribute.data.version : attribute.version;
}
