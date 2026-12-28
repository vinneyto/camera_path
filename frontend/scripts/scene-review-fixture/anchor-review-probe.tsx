import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { Vector3 } from "three";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { Vec3 } from "@camera-path/types/project";

export function AnchorReviewProbe() {
  const { camera, gl, scene } = useThree();
  const { orbitCamera } = useViewportServices();
  const store = useEditorStoreApi();
  useLayoutEffect(() => {
    Object.assign(window, {
      frameAnchorFixture: () => {
        const port = orbitCamera.current;
        if (!port) return false;
        port.set(
          {
            ...port.get(),
            position: [0, 5, 13],
            target: [0, 0.65, 0],
            fov: 42,
            zoom: 1,
          },
          () => orbitCamera.takeOwnership(),
        );
        return true;
      },
      projectAnchorPoint: (world: Vec3) => {
        const point = new Vector3(...world).project(camera);
        const rect = gl.domElement.getBoundingClientRect();
        return {
          x: rect.left + ((point.x + 1) * rect.width) / 2,
          y: rect.top + ((1 - point.y) * rect.height) / 2,
        };
      },
      readAnchorInteraction: () => {
        let handles = 0;
        scene.traverseVisible((object) => {
          if (object.name === "anchor-height-handle") handles++;
        });
        const state = store.getState();
        return { handles, referenceText: state.chatComposer.message };
      },
    });
  }, [camera, gl, orbitCamera, scene, store]);
  return null;
}
