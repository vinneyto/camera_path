"use client";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import {
  useCameraState,
  useEditorTool,
  useSceneInteraction,
} from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";
import { Move3D, Rotate3D } from "lucide-react";

export function TransformToolbar() {
  const { canEdit } = useAuth();
  const { widget, selectedObjectId } = useSceneInteraction();
  const scene = useSceneModels();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const { setSceneWidget } = useEditorActions();
  if (!canEdit) return null;
  const selectedSkybox = scene.data?.data.some(
    (object) => object.id === selectedObjectId && object.skybox,
  );
  const disabled =
    cameraMode !== "orbit" || activeTool !== null || selectedSkybox;
  return (
    <div
      role="group"
      aria-label="Object transform mode"
      className="flex gap-1 max-md:flex-col max-md:gap-2"
    >
      <Button
        aria-label="Move object"
        title="Move object"
        aria-pressed={widget === "position"}
        className="max-md:size-11 max-md:rounded-full max-md:p-0 max-md:disabled:pointer-events-auto"
        disabled={disabled}
        onClick={() => setSceneWidget("position")}
        size="sm"
        variant={widget === "position" ? "default" : "outline"}
      >
        <Move3D className="size-3.5 max-md:size-4.5" aria-hidden />
      </Button>
      <Button
        aria-label="Rotate object"
        title="Rotate object"
        aria-pressed={widget === "rotation"}
        className="max-md:size-11 max-md:rounded-full max-md:p-0 max-md:disabled:pointer-events-auto"
        disabled={disabled}
        onClick={() => setSceneWidget("rotation")}
        size="sm"
        variant={widget === "rotation" ? "default" : "outline"}
      >
        <Rotate3D className="size-3.5 max-md:size-4.5" aria-hidden />
      </Button>
    </div>
  );
}
