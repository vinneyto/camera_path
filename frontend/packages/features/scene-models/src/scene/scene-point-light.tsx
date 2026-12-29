"use client";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { viewportTimelineVisibilityDependents } from "@camera-path/scene-runtime/viewport/with-viewport-timeline-visibility-dependents";
import type { PointSceneLight } from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";
import type { ThreeElements } from "@react-three/fiber";
import { useLayoutEffect, useRef } from "react";
import type { PointLight } from "three";

type Props = Pick<ThreeElements["pointLight"], "name"> & {
  light: PointSceneLight;
  position: Vec3;
  bounds: SceneSurfaceBounds | null;
  authoredVisible: boolean;
  timelineLightId: string | null;
};

export function ScenePointLight({
  name,
  light,
  position,
  bounds,
  authoredVisible,
  timelineLightId,
}: Props) {
  const ref = useRef<PointLight>(null);
  useLayoutEffect(() => {
    const object = ref.current;
    if (!object || timelineLightId === null) return;
    viewportTimelineVisibilityDependents.set(object, {
      id: timelineLightId,
      authoredVisible,
    });
    return () => {
      viewportTimelineVisibilityDependents.delete(object);
    };
  }, [timelineLightId, authoredVisible]);
  const far = bounds
    ? Math.max(
        1,
        (Math.hypot(
          bounds.center[0] - position[0],
          bounds.center[1] - position[1],
          bounds.center[2] - position[2],
        ) +
          bounds.radius) *
          1.1,
      )
    : 100;
  useLayoutEffect(() => {
    ref.current?.shadow.camera.updateProjectionMatrix();
  }, [far]);
  return (
    <pointLight
      ref={ref}
      name={name}
      position={position}
      visible={authoredVisible}
      color={light.color}
      intensity={light.intensity}
      castShadow={light.cast_shadow}
      shadow-mapSize={[512, 512]}
      shadow-camera-near={0.02}
      shadow-camera-far={far}
      shadow-bias={-0.0001}
      shadow-normalBias={0.003}
    />
  );
}
