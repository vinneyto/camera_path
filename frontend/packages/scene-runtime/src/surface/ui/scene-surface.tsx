"use client";
import type { ThreeEvent } from "@react-three/fiber";
import { useEffect, useEffectEvent, useLayoutEffect } from "react";

import type { SceneSurfaceProps } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import { useGaussianCloud } from "@camera-path/scene-runtime/surface/ui/use-gaussian-cloud";

export function SceneSurface({
  name,
  initialWorldMatrix,
  hovered = false,
  selected = false,
  onProgress,
  onClick,
  onContextMenu,
  onDoubleClick,
  onError,
  onLoading,
  onPointerCancel,
  onPointerDown,
  onPointerEnter,
  onPointerLeave,
  onPointerMove,
  onPointerOut,
  onPointerOver,
  onPointerUp,
  onReady,
  onSurfaceClick,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onWheel,
  raycastable = true,
  renderObject = true,
  resourceKey,
  retry,
  sceneObjectId,
  source,
  ...objectProps
}: SceneSurfaceProps & { retry?: object }) {
  const [cloud, loading, error] = useGaussianCloud({
    name,
    onProgress,
    initialWorldMatrix,
    resourceKey,
    retry,
    source,
  });
  const notifyStatus = useEffectEvent(() => {
    if (loading) onLoading?.();
    if (error !== null) onError?.(error);
    const bounds = cloud?.bounds;
    if (bounds !== null && bounds !== undefined) onReady?.({ bounds });
  });

  useLayoutEffect(() => {
    cloud?.setInteractionState(hovered, selected);
    return () => cloud?.setInteractionState(false, false);
  }, [cloud, hovered, selected]);

  useEffect(() => {
    notifyStatus();
  }, [cloud, error, loading]);

  function surfaceHit(
    instance: NonNullable<typeof cloud>,
    event: ThreeEvent<MouseEvent>,
  ) {
    return { ...instance.getHit(event, event.ray), sceneObjectId };
  }

  function handleClick(event: ThreeEvent<MouseEvent>) {
    if (cloud === null) return;
    event.stopPropagation();
    onSurfaceClick?.(surfaceHit(cloud, event));
    if (typeof onClick === "function") onClick(event);
  }

  function handlePointerDown(event: ThreeEvent<PointerEvent>) {
    if (cloud === null) return;
    if (onSurfacePointerDown) event.stopPropagation();
    onSurfacePointerDown?.(surfaceHit(cloud, event), event);
    if (typeof onPointerDown === "function") onPointerDown(event);
  }

  function handlePointerMove(event: ThreeEvent<PointerEvent>) {
    if (cloud === null) return;
    if (onSurfacePointerMove) event.stopPropagation();
    onSurfacePointerMove?.(surfaceHit(cloud, event), event);
    if (typeof onPointerMove === "function") onPointerMove(event);
  }

  function handlePointerUp(event: ThreeEvent<PointerEvent>) {
    if (cloud === null) return;
    if (onSurfacePointerUp) event.stopPropagation();
    onSurfacePointerUp?.(surfaceHit(cloud, event), event);
    if (typeof onPointerUp === "function") onPointerUp(event);
  }

  const interactionProps = raycastable
    ? {
        onClick: handleClick,
        onContextMenu,
        onDoubleClick,
        onPointerCancel,
        onPointerDown: handlePointerDown,
        onPointerEnter,
        onPointerLeave,
        onPointerMove: handlePointerMove,
        onPointerOut,
        onPointerOver,
        onPointerUp: handlePointerUp,
        onWheel,
      }
    : {};

  return cloud && renderObject ? (
    <primitive
      {...objectProps}
      {...interactionProps}
      dispose={null}
      object={cloud.object}
      userData={{
        ...cloud.object.userData,
        ...objectProps.userData,
        sceneSurfacePickable: raycastable,
      }}
    />
  ) : null;
}
