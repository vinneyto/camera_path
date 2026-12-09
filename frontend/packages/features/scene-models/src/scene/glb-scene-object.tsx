"use client";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { useEffect, useEffectEvent, useState } from "react";
import type { CloudSceneObjectProps } from "./cloud-scene-object";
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
  onReady,
  onLoading,
  onError,
  raycastable,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onPointerOut,
  onPointerCancel,
}: CloudSceneObjectProps) {
  const [bounds, setBounds] = useState<SceneSurfaceBounds | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const notifyBounds = useEffectEvent(() => {
    if (bounds)
      onReady?.({ bounds: transformSceneObjectBounds(bounds, worldMatrix) });
  });
  useEffect(() => {
    notifyBounds();
  }, [bounds, worldMatrix, effectiveVisible, cloud.id]);
  const notifyLoad = useEffectEvent(() => {
    if (error) onError?.(error);
    else if (!bounds) onLoading?.();
  });
  useEffect(() => {
    notifyLoad();
  }, [bounds, error, cloud.id]);

  return (
    <SceneObjectInteractor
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
      {() => (
        <GlbSurface
          fileKey={`${cloud.library_asset_id}:${cloud.library_asset_file_id}`}
          url={cloud.download_url}
          onReady={({ bounds }) => {
            setError(null);
            setBounds(bounds);
          }}
          onLoading={() => {
            setError(null);
            setBounds(null);
          }}
          onError={(error) => {
            setBounds(null);
            setError(error);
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
  );
}
