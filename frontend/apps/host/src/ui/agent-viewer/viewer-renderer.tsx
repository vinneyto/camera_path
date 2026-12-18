"use client";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect } from "react";
import { Box3, PerspectiveCamera, Sphere, Vector3, WebGLRenderer } from "three";
import { readSceneFrameMetadata } from "@camera-path/scene-runtime/viewport/read-scene-frame-metadata";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { applyViewerCamera } from "./apply-viewer-camera";
import type { ViewerSession } from "./viewer-session";

export function ViewerRenderer({ session }: { session: ViewerSession }) {
  const { gl, scene } = useThree();
  const { backend } = useSceneServices();
  useLayoutEffect(() => {
    if (!(gl instanceof WebGLRenderer) || !backend.renderStillFrame) {
      session.fail(
        new Error("Unsupported viewer renderer. WebGL/Spark is required."),
      );
      return;
    }
    const canvas = gl.domElement;
    const lost = () => session.fail(new Error("WebGL context lost."));
    canvas.addEventListener("webglcontextlost", lost);
    const disconnect = session.connect(
      async ({ camera: requested, viewport, capture }) => {
        if (gl.getContext().isContextLost())
          throw new Error("WebGL context lost.");
        gl.setPixelRatio(1);
        gl.setSize(viewport.rasterWidth, viewport.rasterHeight, false);
        canvas.style.width = `${viewport.cssWidth}px`;
        canvas.style.height = `${viewport.cssHeight}px`;
        const camera = new PerspectiveCamera(
          42,
          viewport.cssWidth / viewport.cssHeight,
          0.01,
          100,
        );
        camera.position.set(4, 3, 6);
        if (requested) {
          applyViewerCamera(camera, requested);
        } else {
          const sphere = new Sphere().makeEmpty();
          for (const bound of session.bounds.values()) {
            if (bound.min && bound.max) {
              sphere.union(
                new Box3(
                  new Vector3(...bound.min),
                  new Vector3(...bound.max),
                ).getBoundingSphere(new Sphere()),
              );
            } else {
              sphere.union(
                new Sphere(new Vector3(...bound.center), bound.radius),
              );
            }
          }
          const target = sphere.isEmpty() ? new Vector3() : sphere.center;
          if (!sphere.isEmpty()) {
            const halfFov = (42 * Math.PI) / 360;
            const distance =
              (Math.max(sphere.radius, 0.1) /
                Math.sin(
                  Math.min(
                    halfFov,
                    Math.atan(Math.tan(halfFov) * camera.aspect),
                  ),
                )) *
              1.15;
            camera.position.normalize().multiplyScalar(distance).add(target);
            camera.far = Math.max(100, distance + 4 * sphere.radius);
          }
          camera.lookAt(target);
          camera.updateProjectionMatrix();
          camera.updateMatrixWorld(true);
        }
        await backend.renderStillFrame!(scene, camera);
        const sceneView = readSceneFrameMetadata(canvas, camera);
        if (
          sceneView.raster_width !== viewport.rasterWidth ||
          sceneView.raster_height !== viewport.rasterHeight ||
          Math.abs(sceneView.css_width - viewport.cssWidth) > 0.02 ||
          Math.abs(sceneView.css_height - viewport.cssHeight) > 0.02
        ) {
          throw new Error(
            "Renderer did not produce the requested viewport dimensions.",
          );
        }
        const png = capture ? canvas.toDataURL("image/png") : "";
        if (capture && !png.startsWith("data:image/png;base64,"))
          throw new Error("Could not encode the rendered frame.");
        return {
          renderer: "webgl",
          revision: session.getStatus().revision!,
          sceneView,
          png,
        };
      },
    );
    return () => {
      canvas.removeEventListener("webglcontextlost", lost);
      disconnect();
    };
  }, [backend, gl, scene, session]);
  return null;
}
