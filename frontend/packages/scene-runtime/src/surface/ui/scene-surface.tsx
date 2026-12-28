"use client";
import type { ThreeEvent } from "@react-three/fiber";
import { useEffect, useEffectEvent, useLayoutEffect } from "react";
import { GROUP_FOCUS_OUTSIDE_LAYER } from "@camera-path/render-pipeline";

import type { SceneSurfaceProps } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import { useGaussianCloud } from "@camera-path/scene-runtime/surface/ui/use-gaussian-cloud";

export function SceneSurface({
  name,
  initialWorldMatrix,
  hovered = false,
  selected = false,
  focusOutside = false,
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
  commentOnly = false,
  renderObject = true,
  resourceKey,
  fileKey,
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
    fileKey,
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
  useLayoutEffect(() => {
    if (!cloud || !focusOutside) return;
    const enabled = cloud.object.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER);
    cloud.object.layers.enable(GROUP_FOCUS_OUTSIDE_LAYER);
    cloud.setGroupFocusOutside?.(true);
    return () => {
      if (!enabled) cloud.object.layers.disable(GROUP_FOCUS_OUTSIDE_LAYER);
      cloud.setGroupFocusOutside?.(false);
    };
  }, [cloud, focusOutside]);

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

  const interactionProps =
    raycastable && !commentOnly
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
      : commentOnly
        ? {
            onPointerCancel,
            onPointerDown: onSurfacePointerDown ? handlePointerDown : undefined,
            onPointerMove: onSurfacePointerMove ? handlePointerMove : undefined,
            onPointerOut,
            onPointerUp: onSurfacePointerUp ? handlePointerUp : undefined,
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
        sceneSurfacePickable: raycastable && !commentOnly,
        commentPlacementOccluder: commentOnly,
      }}
    />
  ) : null;
}
