"use client";

import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { OrbitCameraPort } from "@camera-path/scene-runtime/viewport/orbit-camera-port";
import type { Vec3 } from "@camera-path/types/project";
import { useLayoutEffect, type RefObject } from "react";
import type { PerspectiveCamera } from "three";
import type { OrbitControls } from "three-stdlib";
import { stopOrbitControlsInertia } from "../lib/stop-orbit-controls-inertia";

export function useEditorOrbitCamera(
  controlsRef: RefObject<OrbitControls | null>,
  orbit: boolean,
  setOrbitTarget: (target: Vec3) => void,
) {
  const { orbitCamera } = useViewportServices();
  useLayoutEffect(() => {
    const controls = controlsRef.current;
    if (!orbit || !controls) return;
    const camera = controls.object;
    if (!("isPerspectiveCamera" in camera) || !camera.isPerspectiveCamera)
      return;
    const perspective = camera as PerspectiveCamera;
    const port: OrbitCameraPort = {
      get: () => ({
        position: perspective.position.toArray(),
        target: controls.target.toArray(),
        fov: perspective.fov,
        zoom: perspective.zoom,
        near: perspective.near,
        far: perspective.far,
      }),
      set: ({ position, target, fov, zoom, near, far }, authorize) => {
        stopOrbitControlsInertia(controls);
        // OrbitControls can synchronously publish a change while settling.
        authorize();
        perspective.position.fromArray(position);
        controls.target.fromArray(target);
        perspective.fov = fov;
        perspective.zoom = zoom;
        perspective.near = near;
        perspective.far = far;
        controls.update();
        perspective.updateProjectionMatrix();
        perspective.updateMatrixWorld();
        setOrbitTarget(controls.target.toArray());
      },
    };
    return orbitCamera.connect(port);
  }, [controlsRef, orbit, orbitCamera, setOrbitTarget]);
}
