import { useDisplayedLidarTimeline } from "@camera-path/api/resources/use-displayed-lidar-timeline";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef } from "react";
import {
  InstancedBufferGeometry,
  Mesh,
  MeshPhongMaterial,
  Vector2,
} from "three";

export function LidarSubmissionProbe() {
  const get = useThree((state) => state.get);
  const store = useEditorStoreApi();
  const { applyHandoff, reviewAfter } = useSceneServices();
  const { keyframe, trajectory } = useDisplayedLidarTimeline();
  const draws = useRef<object[]>([]);
  useLayoutEffect(() => {
    const { scene, gl } = get();
    Object.assign(window, { readLidarDraws: () => draws.current });
    const previous = scene.onAfterRender;
    scene.onAfterRender = (...args) => {
      previous.apply(scene, args);
      // Exclude the sensor's off-screen depth/range passes.
      if (gl.getRenderTarget()) return;
      const sensors: {
        bins: number;
        shader?: { size: number[]; fov: number };
      }[] = [];
      scene.traverse((object) => {
        if (
          object.name === "LiDAR hits" &&
          object instanceof Mesh &&
          object.geometry instanceof InstancedBufferGeometry &&
          object.material instanceof MeshPhongMaterial
        ) {
          const { uniforms } = gl.properties.get(object.material) as {
            uniforms?: {
              lidarSize?: { value: Vector2 };
              verticalFov?: { value: number };
            };
          };
          // A newly configured sensor has a mesh immediately, but the shader
          // only runs once its first asynchronous range capture is ready.
          sensors.push({
            bins: object.geometry.instanceCount,
            shader:
              object.visible && uniforms?.lidarSize && uniforms.verticalFov
                ? {
                    size: uniforms.lidarSize.value.toArray(),
                    fov: uniforms.verticalFov.value,
                  }
                : undefined,
          });
        }
      });
      draws.current.push({
        kind: !applyHandoff
          ? "normal"
          : reviewAfter === applyHandoff.successor
            ? "successor"
            : "held",
        held: !!store.getState().sceneApplyHandoff,
        revision: trajectory?.revision,
        keyframe,
        sensors,
      });
    };
    return () => {
      scene.onAfterRender = previous;
    };
  }, [get, store, applyHandoff, reviewAfter, keyframe, trajectory]);
  return null;
}
