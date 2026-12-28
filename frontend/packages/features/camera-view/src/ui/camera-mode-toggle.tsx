"use client";
import { Camera, Orbit } from "lucide-react";

import { Button } from "@camera-path/ui-kit";
import { cn } from "@camera-path/ui-kit/lib/cn";

import type { CameraMode } from "@camera-path/types/editor-state";
import { useCameraMode } from "../ports/use-camera-mode";

interface CameraModeToggleProps {
  onModeChange: (mode: CameraMode) => void;
  trajectoryAvailable: boolean;
}

export function CameraModeToggle({
  onModeChange,
  trajectoryAvailable,
}: CameraModeToggleProps) {
  const { cameraMode, setCameraMode } = useCameraMode();
  const trajectoryMode = cameraMode === "trajectory";
  const label = trajectoryMode
    ? "Return to orbit camera"
    : "View from trajectory camera";
  const nextMode = trajectoryMode ? "orbit" : "trajectory";

  return (
    <Button
      aria-label={label}
      aria-pressed={trajectoryMode}
      className={cn(
        "max-md:size-11 max-md:rounded-full max-md:p-0 max-md:disabled:pointer-events-auto",
        trajectoryMode
          ? "shadow-sm"
          : "bg-background/85 text-foreground shadow-sm backdrop-blur",
      )}
      disabled={!trajectoryAvailable && !trajectoryMode}
      onClick={() => {
        onModeChange(nextMode);
        setCameraMode(nextMode);
      }}
      size="sm"
      title={
        trajectoryAvailable
          ? label
          : "Add a trajectory or a seconds orientation key to enable camera view"
      }
      variant={trajectoryMode ? "default" : "outline"}
    >
      {trajectoryMode ? (
        <Orbit className="size-3.5 max-md:size-4.5" aria-hidden />
      ) : (
        <Camera className="size-3.5 max-md:size-4.5" aria-hidden />
      )}
      <span className="max-md:hidden">
        {trajectoryMode ? "Orbit view" : "Camera view"}
      </span>
    </Button>
  );
}
