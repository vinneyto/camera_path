"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useEditorTool, usePlaybackState } from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { OrbitControls } from "@react-three/drei";
import { useEffect, useRef } from "react";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import { stopOrbitControlsInertia } from "../lib/stop-orbit-controls-inertia";
import { useCameraMode } from "../ports/use-camera-mode";
import { CameraViewOffset } from "./camera-view-offset";
import { PlaybackCamera } from "./playback-camera";
import { TrajectoryCameraControl } from "./trajectory-camera-control";
import { useEditorOrbitCamera } from "./use-editor-orbit-camera";
import { useStopOrbitControlsInertia } from "./use-stop-orbit-controls-inertia";
export function CameraViewScene() {
  const { trajectory } = useDisplayedTrajectory();
  const playback = usePlaybackState();
  const tool = useEditorTool().activeTool;
  const canOrbit = tool === null || tool === "comment";
  const { cameraMode, setCameraMode } = useCameraMode();
  const services = useSceneServices();
  const controls = useRef<OrbitControlsImpl>(null);
  const viewport = useViewportServices();
  useEditorOrbitCamera(
    controls,
    cameraMode === "orbit",
    services.setOrbitTarget,
  );
  const available = Boolean(trajectory?.position_segments.length);
  const moving =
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
      !available &&
      !services.capturePresentation
    )
      setCameraMode("orbit");
  }, [cameraMode, available, services.capturePresentation, setCameraMode]);
  return (
    <>
      <CameraViewOffset bottomInset={services.bottomInset} />
      {cameraMode === "orbit" ? (
        <>
          {available && moving && trajectory && (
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
        available && <TrajectoryCameraControl />
      )}
    </>
  );
}
