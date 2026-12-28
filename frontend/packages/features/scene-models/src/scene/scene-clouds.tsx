"use client";
import { useMemo, useState } from "react";
import { GroupFocusFog } from "@camera-path/render-pipeline";
import { Matrix4, Quaternion, Vector3 } from "three";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import type { SceneObjectTransformInteraction } from "@camera-path/types/scene-object-transform";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { createPlacementPreviewCloud } from "@camera-path/feature-scene-models/scene/create-placement-preview-cloud";
import { CloudSceneObject } from "@camera-path/feature-scene-models/scene/cloud-scene-object";
import type { PlacementPreview } from "@camera-path/feature-scene-models/scene/use-cloud-placement-interaction";
import type {
  SceneSurfacePointerHandler,
  SceneSurfaceProps,
} from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import type {
  CommentPreviewHit,
  CommentPreviewSurface,
} from "@camera-path/types/editor-state";
import { useSceneModelSources } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import type { SceneObject } from "@camera-path/types/api";
import type { ThreeEvent } from "@react-three/fiber";

import { PrimitiveSceneObject } from "./primitive-scene-object";
import { GlbSceneObject } from "./glb-scene-object";
import { sceneModelSourceKey } from "@camera-path/types/scene-model-source-key";
import { SceneGroupSelection } from "./scene-group-selection";
import { CloudLoadingRing } from "./cloud-loading-ring";
import { offsetWorldMatrix } from "@camera-path/scene-runtime/interaction/offset-world-matrix";
import { mapGroupPresentationPoint } from "@camera-path/scene-runtime/interaction/map-group-presentation-point";

interface SceneCloudsProps {
  readOnly?: boolean;
  interactionDisabled?: boolean;
  canonicalGeometry?: (id: string) => boolean;
  occludeCommentPlacement?: boolean;
  previewCommentSurfaces?: ReadonlyMap<string, CommentPreviewSurface>;
  previewCommentHit?: (id: string) => CommentPreviewHit | undefined;
  boundsSource?: object;
  meshBoundsBeforeFrame?: boolean;
  transformInteraction?: SceneObjectTransformInteraction;
  explodedOffsets?: ReadonlyMap<string, Vector3>;
  groupCommentPlacement?: () => (() => boolean) | undefined;
  scope?: ReturnType<typeof createSceneGroupScope>;
  selectedGroupId?: string | null;
  transformGroupEditable?: boolean;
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
  previewCommentSurfaces,
  previewCommentHit,
  boundsSource,
  meshBoundsBeforeFrame,
  transformInteraction,
  explodedOffsets,
  groupCommentPlacement,
  scope,
  selectedGroupId,
  transformGroupEditable = false,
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
  const modelSources = useSceneModelSources();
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
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set());
  function setLoadSettled(key: string, value: boolean) {
    setSettled((previous) => {
      if (previous.has(key) === value) return previous;
      const current = new Set(previous);
      if (value) current.add(key);
      else current.delete(key);
      return current;
    });
  }
  const roots = createSceneGroupScope(displayClouds, []);
  const groups = new Map(
    displayClouds
      .filter((object) => object.group)
      .map((object) => [object.id, object]),
  );
  const selection = selectedGroupId ? groups.get(selectedGroupId) : undefined;
  const canShowSelection =
    selection &&
    !readOnly &&
    !interactionDisabled &&
    (!scope || scope.selectionId(selection.id) === selection.id) &&
    (canonicalGeometry?.(selection.id) ?? true) &&
    transforms.get(selection.id)!.visible;
  function owner(cloud: SceneObject, resourceKey: string | undefined) {
    return JSON.stringify([
      resourceKey ?? [cloud.project_id, cloud.id],
      sceneModelSourceKey(cloud),
      cloud.primitive ? undefined : modelSources?.id,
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
    if (cloud.group || !preparedTransforms?.get(cloud.id)?.visible) continue;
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
  const pendingGroups = new Set<string>();
  const surfaces = entries
    .filter(
      ({ cloud, hidden }) =>
        !cloud.group &&
        (cloud.primitive ||
          (modelSources !== null && !modelSources?.signal.aborted)) &&
        (!readOnly || hidden || transforms.get(cloud.id)!.visible),
    )
    .map(({ cloud, resourceKey, preview, hidden }) => {
      const key = owner(cloud, resourceKey);
      const incoming = !preview ? preparedByKey.get(key) : undefined;
      const forIncoming = incoming ? preparing : undefined;
      const space = hidden ? preparedTransforms! : transforms;
      const { matrix, visible } = space.get(cloud.id)!;
      const shown = !hidden && visible;
      const offset =
        !preview && !hidden ? explodedOffsets?.get(cloud.id) : undefined;
      const selectionId = scope ? scope.selectionId(cloud.id) : cloud.id;
      const outside = Boolean(scope?.activeGroupId && !selectionId && !preview);
      const root = preview || hidden ? null : roots.selectionId(cloud.id);
      const loadGroup =
        !cloud.primitive && root && groups.has(root) ? root : null;
      if (loadGroup && shown && !settled.has(key)) pendingGroups.add(loadGroup);
      const live =
        !preview &&
        !hidden &&
        !outside &&
        !interactionDisabled &&
        (canonicalGeometry?.(cloud.id) ?? true);
      // Register displayed noncanonical geometry in the same R3F hit order
      // as saved surfaces; even an ineligible hit must block surfaces behind it.
      const occludes =
        !live &&
        !preview &&
        !outside &&
        !interactionDisabled &&
        interactive &&
        shown &&
        occludeCommentPlacement;
      const commentPickable = Boolean(
        groupCommentPlacement && live && shown && interactive,
      );
      function savedCommentContact(
        handler: SceneSurfacePointerHandler | undefined,
      ): SceneSurfacePointerHandler | undefined {
        if (!handler || !commentPickable) return handler;
        return (hit, event) => {
          const isCurrent = groupCommentPlacement?.();
          if (!isCurrent) {
            blockCommentPlacement(event);
            return;
          }
          // Resolve ownership from the placement, not the intersected mesh,
          // asset, or group selection ID. Only then change coordinate spaces.
          handler(
            {
              ...hit,
              sceneObjectId: cloud.id,
              groupCommentPlacement: {
                isCurrent,
                assembledPosition: mapGroupPresentationPoint(
                  hit.position,
                  offset,
                  "assembled",
                ),
              },
            },
            event,
          );
        };
      }
      // Proposal pins store an After-world point, not the preview placement ID.
      // An exploded preview part cannot supply that unambiguous placement;
      // keep it an occluder, without borrowing saved-part or proposal authority.
      const commentOnly =
        occludes &&
        !offset?.lengthSq() &&
        previewCommentSurfaces?.has(cloud.id);
      function previewHandler(
        handler: SceneSurfacePointerHandler | undefined,
      ): SceneSurfacePointerHandler | undefined {
        if (!handler) return;
        return (hit, event) => {
          const provenance = previewCommentHit?.(cloud.id);
          if (!provenance) return blockCommentPlacement(event);
          handler(
            { ...hit, sceneObjectId: undefined, commentPreview: provenance },
            event,
          );
        };
      }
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
          worldMatrix={matrix}
          presentationMatrix={offset && offsetWorldMatrix(matrix, offset)}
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
          selectionId={live ? (selectionId ?? undefined) : undefined}
          focusOutside={outside && shown}
          suppressLoadingRing={!!loadGroup}
          effectiveVisible={shown}
          hoverable={live && !readOnly}
          selectable={live && !readOnly}
          boundsSource={forIncoming?.boundsSource ?? boundsSource}
          {...(Component !== CloudSceneObject && {
            meshBoundsBeforeFrame: !preview && !hidden && meshBoundsBeforeFrame,
          })}
          resourceKey={key}
          retry={forIncoming?.retry}
          raycastable={live && shown && interactive && !explodedOffsets}
          commentOnly={commentOnly || (commentPickable && !!explodedOffsets)}
          commentPlacementOccluder={
            occludes && !commentOnly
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
                  setLoadSettled(key, true);
                  if (!hidden) onReady(cloud.id, surface);
                  forIncoming?.onReady(cloud.id, surface);
                }
          }
          onLoading={
            preview
              ? undefined
              : () => {
                  setLoadSettled(key, false);
                  if (!hidden) onLoading(cloud.id);
                  forIncoming?.onLoading(cloud.id);
                }
          }
          onError={
            preview
              ? undefined
              : (error) => {
                  setLoadSettled(key, true);
                  if (!hidden && (!boundsSource || shown))
                    onError(cloud.id, error);
                  forIncoming?.onError(cloud.id, error);
                }
          }
          {...(live
            ? {
                ...surfaceEvents,
                onSurfacePointerDown: savedCommentContact(
                  surfaceEvents.onSurfacePointerDown,
                ),
                onSurfacePointerMove: savedCommentContact(
                  surfaceEvents.onSurfacePointerMove,
                ),
                onSurfacePointerUp: savedCommentContact(
                  surfaceEvents.onSurfacePointerUp,
                ),
              }
            : commentOnly
              ? {
                  ...surfaceEvents,
                  onSurfacePointerDown: previewHandler(
                    surfaceEvents.onSurfacePointerDown,
                  ),
                  onSurfacePointerMove: previewHandler(
                    surfaceEvents.onSurfacePointerMove,
                  ),
                  onSurfacePointerUp: previewHandler(
                    surfaceEvents.onSurfacePointerUp,
                  ),
                }
              : {})}
        />
      );
    });
  return (
    <>
      {scope?.activeGroupId && !interactionDisabled && <GroupFocusFog />}
      {surfaces}
      {canShowSelection && (
        <SceneGroupSelection
          key={selection.id}
          model={selection}
          worldMatrix={transforms.get(selection.id)!.matrix}
          presentationMatrix={offsetWorldMatrix(
            transforms.get(selection.id)!.matrix,
            explodedOffsets?.get(selection.id),
          )}
          parentMatrix={
            selection.parent_id
              ? transforms.get(selection.parent_id)!.matrix
              : ROOT_MATRIX
          }
          parentRotation={
            selection.parent_id
              ? transforms.get(selection.parent_id)!.rotation
              : ROOT_ROTATION
          }
          editable={transformEditable && transformGroupEditable}
          interaction={transformInteraction}
        />
      )}
      {[...pendingGroups].map((id) => (
        <CloudLoadingRing
          key={id}
          position={new Vector3()
            .setFromMatrixPosition(transforms.get(id)!.matrix)
            .toArray()}
          progress={null}
        />
      ))}
    </>
  );
}
