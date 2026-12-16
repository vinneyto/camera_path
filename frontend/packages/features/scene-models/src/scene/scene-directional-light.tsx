"use client";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { DirectionalSceneLight } from "@camera-path/types/api";
import type { ThreeElements } from "@react-three/fiber";
import { useLayoutEffect, useRef, useState } from "react";
import { Object3D, type DirectionalLight } from "three";
import { fitDirectionalLight } from "./fit-directional-light";

type Props = Pick<ThreeElements["directionalLight"], "name"> & {
  light: DirectionalSceneLight;
  bounds: SceneSurfaceBounds | null;
};

export function SceneDirectionalLight({ name, light, bounds }: Props) {
  const ref = useRef<DirectionalLight>(null);
  // The target needs a world matrix from the scene graph, not just a local position.
  const [target] = useState(() => new Object3D());
  const { center, position, radius } = fitDirectionalLight(
    light.direction,
    bounds,
  );
  useLayoutEffect(() => {
    ref.current?.shadow.camera.updateProjectionMatrix();
  }, [radius]);
  return (
    <>
      <primitive object={target} position={center} />
      <directionalLight
        ref={ref}
        name={name}
        target={target}
        position={position}
        color={light.color}
        intensity={light.intensity}
        castShadow={light.cast_shadow}
        shadow-mapSize={[1024, 1024]}
        shadow-camera-left={-radius}
        shadow-camera-right={radius}
        shadow-camera-bottom={-radius}
        shadow-camera-top={radius}
        shadow-camera-near={0.01}
        shadow-camera-far={radius * 4}
        shadow-bias={-0.0001}
        shadow-normalBias={radius * 0.002}
      />
    </>
  );
}
