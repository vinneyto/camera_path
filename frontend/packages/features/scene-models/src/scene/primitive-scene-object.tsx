"use client";
import { useState } from "react";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { PrimitiveSurface } from "./primitive-surface";
import {
  useReportMeshBounds,
  type MeshSceneObjectProps,
} from "./use-report-mesh-bounds";

export function PrimitiveSceneObject({
  cloud,
  worldMatrix,
  presentationMatrix,
  parentMatrix,
  parentRotation,
  transformInteraction,
  transformEditable = false,
  effectiveVisible,
  timelinePlacement,
  hoverable = true,
  selectable = true,
  selectionId,
  focusOutside,
  boundsSource,
  meshBoundsBeforeFrame,
  commentPlacementOccluder,
  onReady,
  onError,
  raycastable,
  commentOnly,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onPointerOut,
  onPointerCancel,
}: MeshSceneObjectProps) {
  const [bounds, setBounds] = useState<SceneSurfaceBounds | null>(null);
  useReportMeshBounds(bounds, {
    id: cloud.id,
    worldMatrix,
    effectiveVisible,
    boundsSource,
    meshBoundsBeforeFrame,
    onReady,
  });
  return (
    <SceneObjectInteractor
      {...commentPlacementOccluder}
      model={cloud}
      timelinePlacement={timelinePlacement}
      selectionId={selectionId}
      worldMatrix={worldMatrix}
      presentationMatrix={presentationMatrix}
      parentMatrix={parentMatrix}
      parentRotation={parentRotation}
      interaction={transformInteraction}
      editable={transformEditable && effectiveVisible}
      hoverable={hoverable && (effectiveVisible || timelinePlacement)}
      selectable={selectable && (effectiveVisible || timelinePlacement)}
      visible={effectiveVisible}
    >
      {({ hovered, selected }) => (
        <PrimitiveSurface
          parameters={cloud.primitive!}
          name={cloud.id}
          sceneObjectId={cloud.id}
          hovered={hovered}
          selected={selected}
          focusOutside={focusOutside}
          onReady={({ bounds }) => setBounds(bounds)}
          onError={onError}
          raycastable={raycastable}
          commentOnly={commentOnly}
          onSurfacePointerDown={onSurfacePointerDown}
          onSurfacePointerMove={onSurfacePointerMove}
          onSurfacePointerUp={onSurfacePointerUp}
          onPointerOut={onPointerOut}
          onPointerCancel={onPointerCancel}
        />
      )}
    </SceneObjectInteractor>
  );
}
