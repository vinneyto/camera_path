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
import { useCallback, useEffect, useRef } from "react";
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
  const services = useSceneServices();
  const controls = useRef<OrbitControlsImpl>(null);
  const { observeCameraMode } = useEditorActions();
  // Keep the ref stable so the subscription follows the actual controls instance.
  const bindOrbitControls = useCallback(
    (orbit: OrbitControlsImpl | null) => {
      if (!orbit) return;
      controls.current = orbit;
      // Fiber's native wheel listener can outlive the live mode and would
      // cancel HTML wheel events before they reach the Camera View surface.
      const unsubscribe = observeCameraMode((mode) => {
        orbit.enableZoom = mode === "orbit";
      });
      return () => {
        unsubscribe();
        orbit.enableZoom = false;
        controls.current = null;
      };
    },
    [observeCameraMode],
  );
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
      {cameraMode === "orbit" ? (
        <>
          {moving && trajectory && (
            <PlaybackCamera
              trajectory={trajectory}
              elapsed={playback.elapsed}
            />
          )}
          <OrbitControls
            enabled={canOrbit}
            makeDefault
            maxDistance={Infinity}
            minDistance={0.001}
            ref={bindOrbitControls}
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
