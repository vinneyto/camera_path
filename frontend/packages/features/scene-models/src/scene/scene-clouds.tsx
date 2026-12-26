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
  meshBoundsBeforeFrame?: boolean;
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
  preparing?: Pick<
    SceneCloudsProps,
    | "clouds"
    | "boundsSource"
    | "resourceKeyForCloud"
    | "onReady"
    | "onLoading"
    | "onError"
  > & { retry?: object };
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
  meshBoundsBeforeFrame,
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
  preparing,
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
  const preparedClouds = preparing?.clouds;
  const preparedTransforms = useMemo(
    () => preparedClouds && resolveSceneObjectTransforms(preparedClouds),
    [preparedClouds],
  );
  function owner(cloud: SceneObject, resourceKey: string | undefined) {
    return JSON.stringify([
      resourceKey ?? [cloud.project_id, cloud.id],
      sceneModelSourceKey(cloud),
    ]);
  }
  const entries = displayClouds.map((cloud) => ({
    cloud,
    resourceKey: resourceKeyForCloud(cloud.id),
    preview: false,
    hidden: false,
  }));
  const displayedKeys =
    preparing &&
    new Set(entries.map(({ cloud, resourceKey }) => owner(cloud, resourceKey)));
  const preparedByKey = new Map<string, SceneObject>();
  for (const cloud of preparing?.clouds ?? []) {
    if (!preparedTransforms?.get(cloud.id)?.visible) continue;
    const resourceKey = preparing?.resourceKeyForCloud(cloud.id);
    const key = owner(cloud, resourceKey);
    preparedByKey.set(key, cloud);
    if (!displayedKeys?.has(key))
      entries.push({ cloud, resourceKey, preview: false, hidden: true });
  }
  for (const candidate of [preview, placed]) {
    if (
      candidate?.asset.download_url &&
      !entries.some((entry) => entry.resourceKey === candidate.resourceKey)
    )
      entries.push({
        cloud: createPlacementPreviewCloud(candidate),
        resourceKey: candidate.resourceKey,
        preview: true,
        hidden: false,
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
  // Shared resources keep their owner. Different incoming resources load
  // hidden, then their exact keyed owners become visible at takeover.
  return entries
    .filter(({ cloud }) => !readOnly || transforms.get(cloud.id)!.visible)
    .map(({ cloud, resourceKey, preview, hidden }) => {
      const key = owner(cloud, resourceKey);
      const incoming = !preview ? preparedByKey.get(key) : undefined;
      const forIncoming = incoming ? preparing : undefined;
      const space = hidden ? preparedTransforms! : transforms;
      const shown = !hidden && space.get(cloud.id)!.visible;
      const live =
        !preview &&
        !hidden &&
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
        shown &&
        occludeCommentPlacement;
      const Component = cloud.primitive
        ? PrimitiveSceneObject
        : cloud.format === "glb"
          ? GlbSceneObject
          : CloudSceneObject;
      return (
        <Component
          key={key}
          cloud={
            incoming && incoming.download_url !== cloud.download_url
              ? { ...cloud, download_url: incoming.download_url }
              : cloud
          }
          worldMatrix={space.get(cloud.id)!.matrix}
          parentMatrix={
            cloud.parent_id ? space.get(cloud.parent_id)!.matrix : ROOT_MATRIX
          }
          parentRotation={
            cloud.parent_id
              ? space.get(cloud.parent_id)!.rotation
              : ROOT_ROTATION
          }
          transformInteraction={live ? transformInteraction : undefined}
          transformEditable={live && transformEditable}
          effectiveVisible={shown}
          hoverable={live && !readOnly}
          selectable={live && !readOnly}
          boundsSource={forIncoming?.boundsSource ?? boundsSource}
          {...(Component !== CloudSceneObject && {
            meshBoundsBeforeFrame: !preview && !hidden && meshBoundsBeforeFrame,
          })}
          resourceKey={key}
          retry={forIncoming?.retry}
          raycastable={live && shown && interactive}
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
            preview
              ? undefined
              : (surface) => {
                  if (!hidden) onReady(cloud.id, surface);
                  forIncoming?.onReady(cloud.id, surface);
                }
          }
          onLoading={
            preview
              ? undefined
              : () => {
                  if (!hidden) onLoading(cloud.id);
                  forIncoming?.onLoading(cloud.id);
                }
          }
          onError={
            preview
              ? undefined
              : (error) => {
                  if (!hidden && (!boundsSource || shown))
                    onError(cloud.id, error);
                  forIncoming?.onError(cloud.id, error);
                }
          }
          {...(live ? surfaceEvents : {})}
        />
      );
    });
}
