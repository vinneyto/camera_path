"use client";
import { useMemo } from "react";
import { Matrix4, Quaternion } from "three";
import type { SceneObjectTransformInteraction } from "@camera-path/types/scene-object-transform";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { createPlacementPreviewCloud } from "@camera-path/feature-scene-models/scene/create-placement-preview-cloud";
import { CloudSceneObject } from "@camera-path/feature-scene-models/scene/cloud-scene-object";
import type { PlacementPreview } from "@camera-path/feature-scene-models/scene/use-cloud-placement-interaction";
import type { SceneSurfaceProps } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import type { SceneObject } from "@camera-path/types/api";
import type { ThreeEvent } from "@react-three/fiber";

import { PrimitiveSceneObject } from "./primitive-scene-object";
import { GlbSceneObject } from "./glb-scene-object";
import { sceneModelSourceKey } from "./scene-model-source-key";

interface SceneCloudsProps {
  readOnly?: boolean;
  interactionDisabled?: boolean;
  canonicalGeometry?: (id: string) => boolean;
  occludeCommentPlacement?: boolean;
  boundsSource?: object;
  transformInteraction?: SceneObjectTransformInteraction;
  transformEditable?: boolean;
  clouds: SceneObject[];
  preview: PlacementPreview | null;
  placed: PlacementPreview | null;
  resourceKeyForCloud: (id: string) => string | undefined;
  interactive: boolean;
  surfaceEvents: Pick<
    SceneSurfaceProps,
    | "onSurfacePointerDown"
    | "onSurfacePointerMove"
    | "onSurfacePointerUp"
    | "onPointerOut"
    | "onPointerCancel"
  >;
  onReady: (
    id: string,
    surface: Parameters<NonNullable<SceneSurfaceProps["onReady"]>>[0],
  ) => void;
  onError: (id: string, error: Error) => void;
  onLoading: (id: string) => void;
}
const ROOT_MATRIX = new Matrix4();
const ROOT_ROTATION = new Quaternion();

export function SceneClouds({
  clouds,
  readOnly = false,
  interactionDisabled = false,
  canonicalGeometry,
  occludeCommentPlacement = false,
  boundsSource,
  transformInteraction,
  transformEditable = false,
  preview,
  placed,
  resourceKeyForCloud,
  interactive,
  surfaceEvents,
  onReady,
  onError,
  onLoading,
}: SceneCloudsProps) {
  const candidate = transformInteraction?.preview;
  const draft =
    candidate && (canonicalGeometry?.(candidate.id) ?? true)
      ? candidate
      : undefined;
  const displayClouds = useMemo(
    () =>
      draft
        ? clouds.map((cloud) =>
            cloud.id === draft.id ? { ...cloud, ...draft.transform } : cloud,
          )
        : clouds,
    [clouds, draft],
  );
  // Stable world matrices prevent repeated bounds notifications.
  const transforms = useMemo(
    () =>
      resolveSceneObjectTransforms([
        ...displayClouds,
        ...[preview, placed]
          .filter(
            (candidate): candidate is PlacementPreview => candidate !== null,
          )
          .map(createPlacementPreviewCloud),
      ]),
    [displayClouds, preview, placed],
  );
  const entries = displayClouds.map((cloud) => ({
    cloud,
    resourceKey: resourceKeyForCloud(cloud.id),
    preview: false,
  }));
  for (const candidate of [preview, placed]) {
    if (
      candidate?.asset.download_url &&
      !entries.some((entry) => entry.resourceKey === candidate.resourceKey)
    )
      entries.push({
        cloud: createPlacementPreviewCloud(candidate),
        resourceKey: candidate.resourceKey,
        preview: true,
      });
  }
  function blockCommentPlacement(event: ThreeEvent<PointerEvent>) {
    const pointer = event.nativeEvent;
    if (
      !pointer.isPrimary ||
      (pointer.type !== "pointermove" && pointer.button !== 0)
    )
      return;
    event.stopPropagation();
    const pointerOut = surfaceEvents.onPointerOut;
    if (typeof pointerOut === "function") pointerOut(event);
  }
  // A resource keeps one React/R3F owner throughout preview -> saved cloud.
  // Mounting a second primitive for the same object loses R3F pointer registration.
  return entries
    .filter(({ cloud }) => !readOnly || transforms.get(cloud.id)!.visible)
    .map(({ cloud, resourceKey, preview }) => {
      const owner = JSON.stringify([
        resourceKey ?? cloud.id,
        sceneModelSourceKey(cloud),
      ]);
      const { visible, matrix } = transforms.get(cloud.id)!;
      const live =
        !preview &&
        !interactionDisabled &&
        (canonicalGeometry?.(cloud.id) ?? true);
      // Register displayed noncanonical geometry in the same R3F hit order
      // as saved surfaces. It may stop placement but must not emit a hit or
      // become a target for other tools' raycasts.
      const occludes =
        !live &&
        !preview &&
        !interactionDisabled &&
        interactive &&
        visible &&
        occludeCommentPlacement;
      const Component = cloud.primitive
        ? PrimitiveSceneObject
        : cloud.format === "glb"
          ? GlbSceneObject
          : CloudSceneObject;
      return (
        <Component
          key={owner}
          cloud={cloud}
          worldMatrix={matrix}
          parentMatrix={
            cloud.parent_id
              ? transforms.get(cloud.parent_id)!.matrix
              : ROOT_MATRIX
          }
          parentRotation={
            cloud.parent_id
              ? transforms.get(cloud.parent_id)!.rotation
              : ROOT_ROTATION
          }
          transformInteraction={live ? transformInteraction : undefined}
          transformEditable={live && transformEditable}
          effectiveVisible={visible}
          hoverable={live && !readOnly}
          selectable={live && !readOnly}
          boundsSource={boundsSource}
          resourceKey={resourceKey === undefined ? undefined : owner}
          raycastable={live && visible && interactive}
          commentPlacementOccluder={
            occludes
              ? {
                  userData: { commentPlacementOccluder: true },
                  onPointerDown: blockCommentPlacement,
                  onPointerMove: surfaceEvents.onSurfacePointerMove
                    ? blockCommentPlacement
                    : undefined,
                  onPointerUp: surfaceEvents.onSurfacePointerUp
                    ? blockCommentPlacement
                    : undefined,
                }
              : undefined
          }
          onReady={
            preview ? undefined : (surface) => onReady(cloud.id, surface)
          }
          onLoading={preview ? undefined : () => onLoading(cloud.id)}
          onError={
            preview || (boundsSource && !transforms.get(cloud.id)!.visible)
              ? undefined
              : (error) => onError(cloud.id, error)
          }
          {...(live ? surfaceEvents : {})}
        />
      );
    });
}
