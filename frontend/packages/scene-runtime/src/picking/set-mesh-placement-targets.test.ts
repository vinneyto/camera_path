import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Scene,
  Vector3,
} from "three";
import { expect, test } from "vitest";
import { raycastPlacementSurfaces } from "./raycast-placement-surfaces";
import { setMeshPlacementTargets } from "./set-mesh-placement-targets";

test("registers the actual mesh surfaces under event groups without exposing hidden or preview geometry", () => {
  const scene = new Scene();
  const group = new Group();
  const nested = new Group();
  scene.add(group);
  group.add(nested);
  group.userData.sceneSurfacePickable = true; // R3F event owner, not a raycastable mesh.
  const geometry = new BoxGeometry();
  const material = new MeshBasicMaterial();
  try {
    const mesh = new Mesh(geometry, material);
    const hidden = new Mesh(geometry, material);
    const preview = new Mesh(geometry, material);
    hidden.visible = false;
    hidden.position.z = 2;
    preview.position.z = 3;
    nested.add(mesh, hidden);
    scene.add(preview);
    const raycaster = new Raycaster(
      new Vector3(0, 0, 5),
      new Vector3(0, 0, -1),
    );
    expect(raycastPlacementSurfaces(scene, raycaster)).toBeNull();
    setMeshPlacementTargets(group, true);
    expect(raycastPlacementSurfaces(scene, raycaster)?.position).toEqual([
      0, 0, 0.5,
    ]);
    setMeshPlacementTargets(group, false);
    expect(raycastPlacementSurfaces(scene, raycaster)).toBeNull();
  } finally {
    geometry.dispose();
    material.dispose();
  }
});
