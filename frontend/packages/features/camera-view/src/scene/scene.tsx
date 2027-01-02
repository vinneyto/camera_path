"use client";
import { useEditorActions } from "@camera-path/actions";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useEditorTool, usePlaybackState } from "@camera-path/store";
import {
  getProjectClock,
  hasProjectCameraView,
} from "@camera-path/trajectory-math";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { OrbitControls } from "@react-three/drei";
import { useThree } from "@react-three/fiber";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import { stopOrbitControlsInertia } from "../lib/stop-orbit-controls-inertia";
import { useCameraMode } from "../ports/use-camera-mode";
import { CameraViewOffset } from "./camera-view-offset";
import { PlaybackCamera } from "./playback-camera";
import { TrajectoryCameraControl } from "./trajectory-camera-control";
import { useDesktopCameraLook } from "./use-desktop-camera-look";
import { useEditorOrbitCamera } from "./use-editor-orbit-camera";
import { useStopOrbitControlsInertia } from "./use-stop-orbit-controls-inertia";
export function CameraViewScene() {
  const { trajectory, readOnly } = useDisplayedTrajectory();
  const playback = usePlaybackState();
  const tool = useEditorTool().activeTool;
  const canOrbit = tool === null || tool === "comment";
  const { cameraMode, setCameraMode } = useCameraMode();
  const orbitMode = cameraMode === "orbit";
  const services = useSceneServices();
  const camera = useThree((state) => state.camera);
  const controls = useRef<OrbitControlsImpl>(null);
  const { observeCameraMode } = useEditorActions();
  useLayoutEffect(() => {
    // Drei replaces controls for a new camera. Fiber updates the object ref
    // before layout; a callback ref could run for both fibers on replacement.
    const orbit = controls.current;
    if (!orbitMode || !orbit || orbit.object !== camera) return;
    // Disable native zoom on the live mode change, before React unmounts Orbit
    // and before the renderer's DOM listener can cancel the marker wheel.
    const unsubscribe = observeCameraMode((mode) => {
      orbit.enableZoom = mode === "orbit";
    });
    return () => {
      unsubscribe();
      orbit.enableZoom = false;
    };
  }, [camera, observeCameraMode, orbitMode]);
  const viewport = useViewportServices();
  useEditorOrbitCamera(
    controls,
    cameraMode === "orbit",
    services.setOrbitTarget,
  );
  const available = hasProjectCameraView(trajectory);
  const canKeepCameraView = available || !!trajectory?.timeline;
  const sampleDesktopLook = useDesktopCameraLook(
    cameraMode === "trajectory" &&
      canKeepCameraView &&
      !services.viewer &&
      !readOnly &&
      !services.capturePresentation,
  );
  const moving =
    !!trajectory?.timeline?.camera_position ||
    getProjectClock(trajectory ?? null).frameAt(0).cameraProgress !== null;
  useEffect(() => {
    if (cameraMode !== "orbit") viewport.closeMenu();
  }, [cameraMode, viewport]);
  useStopOrbitControlsInertia(controls, cameraMode === "orbit" && !canOrbit);
  useSceneEvent("stopOrbitInertia", () => {
    if (
      cameraMode === "orbit" &&
      canOrbit &&
      !playback.playing &&
      controls.current
    )
      stopOrbitControlsInertia(controls.current);
  });
  useEffect(() => {
    // A canonical capture can temporarily have no route without removing
    // the reviewed trajectory from the interactive viewport.
    if (
      cameraMode === "trajectory" &&
      !canKeepCameraView &&
      !services.capturePresentation
    )
      setCameraMode("orbit");
  }, [
    cameraMode,
    canKeepCameraView,
    services.capturePresentation,
    setCameraMode,
  ]);
  return (
    <>
      <CameraViewOffset bottomInset={services.bottomInset} />
      {orbitMode ? (
        <>
          {moving && trajectory && (
            <PlaybackCamera
              trajectory={trajectory}
              elapsed={playback.elapsed}
            />
          )}
          <OrbitControls
            camera={camera}
            enabled={canOrbit}
            makeDefault
            maxDistance={Infinity}
            minDistance={0.001}
            ref={controls}
            target={services.orbitTarget}
            onChange={() => viewport.events.emit("controlsChange", undefined)}
            onStart={() => viewport.events.emit("controlsStart", undefined)}
            onEnd={() => {
              if (controls.current)
                services.setOrbitTarget(
                  controls.current.target.toArray() as [number, number, number],
                );
            }}
          />
        </>
      ) : (
        canKeepCameraView && (
          <TrajectoryCameraControl sampleDesktopLook={sampleDesktopLook} />
        )
      )}
    </>
  );
}
