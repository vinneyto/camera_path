"use client";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { Vector3, type Matrix4, type Quaternion } from "three";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import type { SceneObjectTransformInteraction } from "@camera-path/types/scene-object-transform";

import {
  SceneSurface,
  type GaussianCloudLoadProgress,
  type SceneSurfaceBounds,
} from "@camera-path/scene-runtime/surface";
import type { SceneSurfaceProps } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import type { SceneObject } from "@camera-path/types/api";
import type { ThreeElements } from "@react-three/fiber";
import { CloudLoadingRing } from "./cloud-loading-ring";
import { transformSceneObjectBounds } from "./transform-scene-object-bounds";
import { sceneModelSourceKey } from "@camera-path/types/scene-model-source-key";

export interface CloudSceneObjectProps extends Omit<
  SceneSurfaceProps,
  "source" | "sceneObjectId" | "fileKey"
> {
  cloud: SceneObject;
  worldMatrix: Matrix4;
  presentationMatrix?: Matrix4;
  parentMatrix: Matrix4;
  parentRotation: Quaternion;
  transformInteraction?: SceneObjectTransformInteraction;
  transformEditable?: boolean;
  effectiveVisible: boolean;
  timelinePlacement?: boolean;
  hoverable?: boolean;
  selectable?: boolean;
  selectionId?: string;
  focusOutside?: boolean;
  suppressLoadingRing?: boolean;
  boundsSource?: object;
  retry?: object;
  commentPlacementOccluder?: Pick<
    ThreeElements["group"],
    "userData" | "onPointerDown" | "onPointerMove" | "onPointerUp"
  >;
}

export function CloudSceneObject({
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
  suppressLoadingRing,
  boundsSource,
  retry,
  commentPlacementOccluder,
  resourceKey,
  onReady,
  onLoading,
  onError,
  onProgress,
  ...props
}: CloudSceneObjectProps) {
  // Source identity is consumed by the resource lease effect.
  const fileKey =
    cloud.library_asset_id && cloud.library_asset_file_id
      ? sceneModelSourceKey(cloud)
      : undefined;
  const source = useMemo(() => {
    if (
      !cloud.download_url ||
      (cloud.format !== "ply" && cloud.format !== "sog")
    )
      throw new Error("Missing library model source");
    return {
      kind: "url" as const,
      url: cloud.download_url,
      format: cloud.format,
    };
  }, [cloud.download_url, cloud.format]);
  const initialWorldMatrix = worldMatrix.toArray();
  const [bounds, setBounds] = useState<SceneSurfaceBounds | null>(null);
  const identity = resourceKey ?? source;
  const [load, setLoad] = useState<{
    identity: typeof identity;
    status: "loading" | "ready";
    progress: GaussianCloudLoadProgress | null;
    error?: Error;
  } | null>(null);
  const loading =
    load?.identity !== identity || (!load.error && load.status === "loading");
  const notifyBounds = useEffectEvent(() => {
    if (bounds && load?.identity === identity && load.status === "ready")
      onReady?.({ bounds: transformSceneObjectBounds(bounds, worldMatrix) });
  });
  useEffect(() => {
    notifyBounds();
  }, [bounds, worldMatrix, effectiveVisible, boundsSource, identity]);
  const error = load?.identity === identity ? load.error : undefined;
  const notifyFailure = useEffectEvent(() => {
    if (error) onError?.(error);
  });
  useEffect(() => {
    notifyFailure();
  }, [error, boundsSource]);
  return (
    <>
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
        editable={transformEditable && effectiveVisible && !loading}
        hoverable={hoverable && (effectiveVisible || timelinePlacement)}
        selectable={selectable && (effectiveVisible || timelinePlacement)}
        visible={effectiveVisible}
      >
        {({ hovered, selected }) => (
          <SceneSurface
            {...props}
            name={cloud.id}
            sceneObjectId={cloud.id}
            resourceKey={resourceKey}
            fileKey={fileKey}
            retry={retry}
            initialWorldMatrix={initialWorldMatrix}
            source={source}
            hovered={hovered}
            selected={selected}
            onReady={(surface) => {
              setBounds(surface.bounds);
              setLoad({ identity, status: "ready", progress: null });
            }}
            onLoading={() => {
              setBounds(null);
              setLoad({ identity, status: "loading", progress: null });
              onLoading?.();
            }}
            onProgress={(progress) => {
              setLoad((current) => ({
                identity,
                status:
                  current?.identity === identity && current.status === "ready"
                    ? "ready"
                    : "loading",
                progress,
              }));
              onProgress?.(progress);
            }}
            onError={(error) => {
              setBounds(null);
              setLoad({ identity, status: "loading", progress: null, error });
            }}
          />
        )}
      </SceneObjectInteractor>
      {!suppressLoadingRing && loading && !error && effectiveVisible && (
        <CloudLoadingRing
          position={new Vector3().setFromMatrixPosition(worldMatrix).toArray()}
          progress={load?.identity === identity ? load.progress : null}
        />
      )}
    </>
  );
}
