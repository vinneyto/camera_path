"use client";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAnchors, useSceneModels } from "@camera-path/api/resources";
import { SceneSelect } from "@camera-path/scene-runtime/interaction/scene-select";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
  useSceneReviewActive,
} from "@camera-path/store";
import { anchorObjectId } from "@camera-path/types/anchor-object-id";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";

export function SceneSelectEffect() {
  const { selectObject, referenceChatObject, enterSceneGroup } =
    useEditorActions();
  const { canvasSelection } = useViewportServices();
  const { canEdit } = useAuth();
  const anchors = useAnchors();
  const heldAnchors = useSceneServices().applyHandoff?.heldAnchorOverlay;
  const models = useSceneModels();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const point = useMobilePointSelection();
  const review = useSceneReviewActive();
  return (
    <SceneSelect
      connect={canvasSelection.connect}
      enabled={
        cameraMode === "orbit" && activeTool === null && !point && !review
      }
      onActivate={(id) => {
        if (!canEdit) return;
        const anchor = (heldAnchors?.items ?? anchors.data?.data)?.find(
          (item) => anchorObjectId(item.id) === id,
        );
        if (anchor) referenceChatObject(anchor.label);
      }}
      onSelect={(id) => {
        const name =
          id === trajectoryObjectId
            ? "Trajectory"
            : models.data?.data.find((item) => item.id === id)?.name;
        selectObject({ id, name: canEdit ? name : undefined });
      }}
      onOpenSelection={(id) => enterSceneGroup(id, models.data?.data ?? [])}
    />
  );
}
