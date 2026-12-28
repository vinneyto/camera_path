"use client";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import type {
  GaussianCloudLoadProgress,
  SceneSurfaceBounds,
} from "@camera-path/scene-runtime/surface";
import { useEffect, useEffectEvent, useState } from "react";
import { Vector3 } from "three";
import { CloudLoadingRing } from "./cloud-loading-ring";
import { GlbSurface } from "./glb-surface";
import { sceneModelSourceKey } from "@camera-path/types/scene-model-source-key";
import {
  useReportMeshBounds,
  type MeshSceneObjectProps,
} from "./use-report-mesh-bounds";

export function GlbSceneObject({
  cloud,
  worldMatrix,
  presentationMatrix,
  parentMatrix,
  parentRotation,
  transformInteraction,
  transformEditable = false,
  effectiveVisible,
  hoverable = true,
  selectable = true,
  selectionId,
  suppressLoadingRing,
  focusOutside,
  boundsSource,
  meshBoundsBeforeFrame,
  retry,
  commentPlacementOccluder,
  onReady,
  onLoading,
  onError,
  onProgress,
  raycastable,
  commentOnly,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onPointerOut,
  onPointerCancel,
}: MeshSceneObjectProps) {
  const [bounds, setBounds] = useState<SceneSurfaceBounds | null>(null);
  const [progress, setProgress] = useState<GaussianCloudLoadProgress | null>(
    null,
  );
  const [failed, setFailed] = useState<Error | null>(null);
  const [loadRetry, setLoadRetry] = useState(retry);
  if (failed && retry && retry !== loadRetry) setLoadRetry(retry);
  useReportMeshBounds(bounds, {
    id: cloud.id,
    worldMatrix,
    effectiveVisible,
    boundsSource,
    meshBoundsBeforeFrame,
    onReady,
  });
  const notifyFailure = useEffectEvent(() => {
    if (failed) onError?.(failed);
  });
  useEffect(() => {
    notifyFailure();
  }, [failed, boundsSource]);
  return (
    <>
      <SceneObjectInteractor
        {...commentPlacementOccluder}
        model={cloud}
        selectionId={selectionId}
        worldMatrix={worldMatrix}
        presentationMatrix={presentationMatrix}
        parentMatrix={parentMatrix}
        parentRotation={parentRotation}
        interaction={transformInteraction}
        editable={transformEditable && effectiveVisible && bounds !== null}
        hoverable={hoverable && effectiveVisible}
        selectable={selectable && effectiveVisible}
        visible={effectiveVisible}
      >
        {({ selected }) => (
          <GlbSurface
            fileKey={
              cloud.library_asset_id && cloud.library_asset_file_id
                ? sceneModelSourceKey(cloud)
                : undefined
            }
            sceneObjectId={cloud.id}
            url={cloud.download_url}
            retry={loadRetry}
            selected={selected}
            focusOutside={focusOutside}
            onReady={({ bounds }) => {
              setBounds(bounds);
            }}
            onLoading={() => {
              setFailed(null);
              setBounds(null);
              setProgress(null);
              onLoading?.();
            }}
            onError={(error) => {
              setBounds(null);
              setFailed(error);
            }}
            onProgress={(progress) => {
              setProgress(progress);
              onProgress?.(progress);
            }}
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
      {!suppressLoadingRing && effectiveVisible && !bounds && !failed && (
        <CloudLoadingRing
          position={new Vector3().setFromMatrixPosition(worldMatrix).toArray()}
          progress={progress}
        />
      )}
    </>
  );
}
