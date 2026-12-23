"use client";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import type {
  GaussianCloudLoadProgress,
  SceneSurfaceBounds,
} from "@camera-path/scene-runtime/surface";
import { useEffect, useEffectEvent, useState } from "react";
import type { CloudSceneObjectProps } from "./cloud-scene-object";
import { Vector3 } from "three";
import { CloudLoadingRing } from "./cloud-loading-ring";
import { GlbSurface } from "./glb-surface";
import { transformSceneObjectBounds } from "./transform-scene-object-bounds";

export function GlbSceneObject({
  cloud,
  worldMatrix,
  parentMatrix,
  parentRotation,
  transformInteraction,
  transformEditable = false,
  effectiveVisible,
  hoverable = true,
  selectable = true,
  boundsSource,
  retry,
  commentPlacementOccluder,
  onReady,
  onLoading,
  onError,
  onProgress,
  raycastable,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onPointerOut,
  onPointerCancel,
}: CloudSceneObjectProps) {
  const [bounds, setBounds] = useState<SceneSurfaceBounds | null>(null);
  const [progress, setProgress] = useState<GaussianCloudLoadProgress | null>(
    null,
  );
  const [failed, setFailed] = useState<Error | null>(null);
  const [loadRetry, setLoadRetry] = useState(retry);
  if (failed && retry && retry !== loadRetry) setLoadRetry(retry);
  const notifyBounds = useEffectEvent(() => {
    if (bounds)
      onReady?.({ bounds: transformSceneObjectBounds(bounds, worldMatrix) });
  });
  useEffect(() => {
    notifyBounds();
  }, [bounds, worldMatrix, effectiveVisible, cloud.id, boundsSource]);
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
        worldMatrix={worldMatrix}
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
            fileKey={`${cloud.library_asset_id}:${cloud.library_asset_file_id}`}
            sceneObjectId={cloud.id}
            url={cloud.download_url}
            retry={loadRetry}
            selected={selected}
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
            onSurfacePointerDown={onSurfacePointerDown}
            onSurfacePointerMove={onSurfacePointerMove}
            onSurfacePointerUp={onSurfacePointerUp}
            onPointerOut={onPointerOut}
            onPointerCancel={onPointerCancel}
          />
        )}
      </SceneObjectInteractor>
      {effectiveVisible && !bounds && !failed && (
        <CloudLoadingRing
          position={new Vector3().setFromMatrixPosition(worldMatrix).toArray()}
          progress={progress}
        />
      )}
    </>
  );
}
