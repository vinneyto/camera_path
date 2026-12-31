"use client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import type {
  ObserveApplyRendererRetirement,
  SceneServices,
} from "@camera-path/scene-runtime/viewport/scene-services-provider";

interface SceneCloudsProps {
  readOnly?: boolean;
  timelineVisibility?: SceneServices["timelineVisibility"];
  interactionDisabled?: boolean;
  canonicalGeometry?: (id: string) => boolean;
  occludeCommentPlacement?: boolean;
  previewCommentSurfaces?: ReadonlyMap<string, CommentPreviewSurface>;
  previewCommentHit?: (id: string) => CommentPreviewHit | undefined;
  boundsSource?: object;
  publishedApply?: SceneServices["publishedApply"];
  meshBoundsBeforeFrame?: boolean;
  transformInteraction?: SceneObjectTransformInteraction;
  explodedOffsets?: ReadonlyMap<string, Vector3>;
  groupCommentPlacement?: () => (() => boolean) | undefined;
  desktopCameraCommentRevision?: () => number | undefined;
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
  onError: (id: string, error: Error, kind?: "hidden-published-glb") => void;
  onLoading: (id: string) => void;
  preparing?: Pick<
    SceneCloudsProps,
    | "clouds"
    | "boundsSource"
    | "resourceKeyForCloud"
    | "onReady"
    | "onLoading"
    | "onError"
  > & {
    retry?: object;
    effectiveVisibility?: ReadonlyMap<string, boolean>;
    canReport?: () => boolean;
    canFinishPublished?: () => boolean;
    observePublishedRetirement?: ObserveApplyRendererRetirement;
    canRecover?: (id: string) => boolean;
  };
}
type StagedAttempt = {
  stamp: object;
  retry?: object;
  lease: SceneObject["download_url"] | boolean;
};
type StagedFailure = StagedAttempt & {
  id: string;
  error: Error;
  reported: boolean;
};
const ROOT_MATRIX = new Matrix4();
const ROOT_ROTATION = new Quaternion();

export function SceneClouds({
  clouds,
  readOnly = false,
  timelineVisibility,
  interactionDisabled = false,
  canonicalGeometry,
  occludeCommentPlacement = false,
  previewCommentSurfaces,
  previewCommentHit,
  boundsSource,
  publishedApply,
  meshBoundsBeforeFrame,
  transformInteraction,
  explodedOffsets,
  groupCommentPlacement,
  desktopCameraCommentRevision,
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
  const visibility = preparing?.effectiveVisibility;
  const candidateStamp = preparing?.boundsSource;
  const provisional = !!candidateStamp && candidateStamp === boundsSource;
  // Give prior failures/bounds a new listener on staging/publication, but
  // don't replay an old error under a new retry token for the same candidate.
  const loadCandidate = candidateStamp ?? publishedApply?.successor;
  const stagedBoundsSource = useMemo(
    () => loadCandidate && { candidateStamp: loadCandidate },
    [loadCandidate],
  );
  const [enrollment, setEnrollment] = useState<{
    stamp: object;
    keys: ReadonlySet<string>;
  }>();
  const retained =
    candidateStamp && enrollment?.stamp === candidateStamp
      ? enrollment.keys
      : undefined;
  let additions: Set<string> | undefined;
  const preparedByKey = new Map<string, SceneObject>();
  for (const cloud of preparing?.clouds ?? []) {
    if (cloud.group) continue;
    const resourceKey = preparing?.resourceKeyForCloud(cloud.id);
    const key = owner(cloud, resourceKey);
    const needed = visibility
      ? visibility.get(cloud.id) === true
      : preparedTransforms?.get(cloud.id)?.visible;
    if (!needed && !retained?.has(key)) continue;
    // Keep an already-started exact owner across seeks and temporary source
    // gaps. Its loaded receipt is still valid only for this file and stamp.
    if (candidateStamp && !retained?.has(key))
      (additions ??= new Set(retained)).add(key);
    preparedByKey.set(key, cloud);
    if (!displayedKeys?.has(key))
      entries.push({ cloud, resourceKey, preview: false, hidden: true });
  }
  if (candidateStamp && additions)
    setEnrollment({ stamp: candidateStamp, keys: additions });
  else if (enrollment && enrollment.stamp !== candidateStamp)
    setEnrollment(undefined);
  const committedStage = useRef<{
    stamp: object;
    retry?: object;
    files: ReadonlyMap<string, SceneObject>;
  }>(undefined);
  const failures = useRef(new Map<string, StagedFailure>());
  function isCurrentAttempt(key: string, attempt: StagedAttempt) {
    const active = committedStage.current;
    const file = active?.files.get(key);
    return (
      !!file &&
      active?.stamp === attempt.stamp &&
      active.retry === attempt.retry &&
      // GLB has one model attempt across nonempty signed URL renewals. A
      // terminal failure still needs recovery if that exact file is shown.
      (file.format === "glb" ? !!file.download_url : file.download_url) ===
        attempt.lease
    );
  }
  function considerFailure(key: string, failure: StagedFailure) {
    if (
      !preparing ||
      failure.reported ||
      !isCurrentAttempt(key, failure) ||
      preparing.canReport?.() === false ||
      preparing.canRecover?.(failure.id) === false
    )
      return;
    failure.reported = true;
    preparing.onError(failure.id, failure.error);
  }
  useLayoutEffect(() => {
    committedStage.current = candidateStamp
      ? { stamp: candidateStamp, retry: preparing?.retry, files: preparedByKey }
      : undefined;
    for (const [key, failure] of failures.current)
      if (!isCurrentAttempt(key, failure)) failures.current.delete(key);
    return () => {
      committedStage.current = undefined;
    };
  });
  useEffect(() => {
    // A seek or restored evidence can make a parked failure actionable again.
    for (const [key, failure] of failures.current)
      considerFailure(key, failure);
  });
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
      const attempt =
        candidateStamp && forIncoming && incoming
          ? {
              stamp: candidateStamp,
              retry: forIncoming.retry,
              lease:
                incoming.format === "glb"
                  ? !!incoming.download_url
                  : incoming.download_url,
            }
          : undefined;
      function canReportIncoming() {
        return (
          !!attempt &&
          isCurrentAttempt(key, attempt) &&
          forIncoming?.canReport?.() !== false
        );
      }
      const observeRetirement = forIncoming?.observePublishedRetirement;
      const space = hidden ? preparedTransforms! : transforms;
      const { matrix, visible } = space.get(cloud.id)!;
      const shown = !hidden && visible;
      const timelinePlacement = !!timelineVisibility && !preview && !hidden;
      const interactionVisible = shown || timelinePlacement;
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
        interactionVisible &&
        occludeCommentPlacement;
      const commentPickable = Boolean(
        groupCommentPlacement && live && interactionVisible && interactive,
      );
      function savedCommentContact(
        handler: SceneSurfacePointerHandler | undefined,
      ): SceneSurfacePointerHandler | undefined {
        if (
          !handler ||
          (!commentPickable &&
            !timelinePlacement &&
            !desktopCameraCommentRevision)
        )
          return handler;
        return (hit, event) => {
          const placementRevision = desktopCameraCommentRevision?.();
          if (desktopCameraCommentRevision && placementRevision === undefined)
            return blockCommentPlacement(event);
          hit =
            placementRevision === undefined
              ? hit
              : { ...hit, placementRevision };
          const timelineFrame = timelineVisibility?.readPresented();
          const timelineCurrent =
            timelineFrame && timelineVisibility?.captureHit(event.object);
          const groupCurrent = commentPickable
            ? groupCommentPlacement?.()
            : undefined;
          if (
            (commentPickable && !groupCurrent) ||
            (timelineFrame && !timelineCurrent)
          ) {
            blockCommentPlacement(event);
            return;
          }
          if (!groupCurrent && !timelineCurrent) return handler(hit, event);
          const assembledPosition = timelineCurrent
            ? timelineCurrent.toAssembled?.(hit.position)
            : mapGroupPresentationPoint(hit.position, offset, "assembled");
          if (!assembledPosition) return blockCommentPlacement(event);
          // Resolve ownership from the placement, not the intersected mesh,
          // asset, or group selection ID. Only then change coordinate spaces.
          handler(
            {
              ...hit,
              sceneObjectId: cloud.id,
              groupCommentPlacement: {
                isCurrent: () =>
                  (groupCurrent?.() ?? true) && (timelineCurrent?.() ?? true),
                assembledPosition,
                ...(timelineCurrent && {
                  isWritable: () =>
                    (groupCurrent?.() ?? true) &&
                    timelineCurrent.retainsContact(),
                }),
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
          const placementRevision = desktopCameraCommentRevision?.();
          if (desktopCameraCommentRevision && placementRevision === undefined)
            return blockCommentPlacement(event);
          const provenance = previewCommentHit?.(cloud.id);
          const timelineFrame = timelineVisibility?.readPresented();
          const timelineCurrent =
            timelineFrame && timelineVisibility?.captureHit(event.object);
          // A proposal pin has no saved placement to re-anchor its point.
          // Require the admitted After geometry, not an inspection displacement.
          if (
            !provenance ||
            (timelineFrame && !timelineCurrent) ||
            timelineCurrent?.hasWorldOffset
          )
            return blockCommentPlacement(event);
          handler(
            {
              ...hit,
              sceneObjectId: undefined,
              commentPreview: provenance,
              ...(placementRevision !== undefined && { placementRevision }),
              ...(timelineCurrent && {
                groupCommentPlacement: {
                  isCurrent: timelineCurrent,
                  assembledPosition: hit.position,
                },
              }),
            },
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
          timelinePlacement={timelinePlacement}
          hoverable={live && !readOnly}
          selectable={live && !readOnly}
          boundsSource={forIncoming ? stagedBoundsSource : boundsSource}
          {...(Component !== CloudSceneObject && {
            meshBoundsBeforeFrame:
              !preview && !hidden && !provisional && meshBoundsBeforeFrame,
          })}
          {...(Component === GlbSceneObject &&
            (forIncoming
              ? {
                  loadScope: stagedBoundsSource,
                  canReportLoad: canReportIncoming,
                  observePublishedRetirement:
                    provisional && attempt && observeRetirement
                      ? (retire: () => void) =>
                          observeRetirement(() => {
                            if (isCurrentAttempt(key, attempt)) retire();
                          })
                      : undefined,
                  // Buffer an outcome in the acknowledged owner before React
                  // publishes. Staged reporting itself still uses canReportIncoming.
                  isLoadCurrent: () =>
                    canReportIncoming() ||
                    (provisional &&
                      !!attempt &&
                      isCurrentAttempt(key, attempt) &&
                      forIncoming.canFinishPublished?.() === true),
                }
              : !preview && !preparing && publishedApply && stagedBoundsSource
                ? {
                    publishedLoad: {
                      ...publishedApply,
                      scope: stagedBoundsSource,
                      rendererCurrent: () =>
                        !modelSources?.signal.aborted &&
                        publishedApply.rendererCurrent(),
                    },
                  }
                : undefined))}
          resourceKey={key}
          retry={forIncoming?.retry}
          raycastable={
            live && interactionVisible && interactive && !explodedOffsets
          }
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
                  if (!hidden && !provisional) {
                    setLoadSettled(key, true);
                    onReady(cloud.id, surface);
                  }
                  if (forIncoming && canReportIncoming()) {
                    failures.current.delete(key);
                    forIncoming.onReady(cloud.id, surface);
                  }
                }
          }
          onLoading={
            preview
              ? undefined
              : () => {
                  if (!hidden && !provisional) {
                    setLoadSettled(key, false);
                    onLoading(cloud.id);
                  }
                  if (forIncoming && canReportIncoming()) {
                    failures.current.delete(key);
                    forIncoming.onLoading(cloud.id);
                  }
                }
          }
          onError={
            preview
              ? undefined
              : (error, transferred?: boolean) => {
                  if (!hidden && !provisional) {
                    setLoadSettled(key, true);
                    if (!boundsSource || shown) onError(cloud.id, error);
                    else if (
                      transferred &&
                      !preparing &&
                      canonicalGeometry?.(cloud.id) !== false
                    )
                      onError(cloud.id, error, "hidden-published-glb");
                  }
                  if (!forIncoming || !attempt || !canReportIncoming()) return;
                  const previous = failures.current.get(key);
                  if (
                    previous?.error === error &&
                    isCurrentAttempt(key, previous)
                  )
                    return;
                  const failure = {
                    ...attempt,
                    id: cloud.id,
                    error,
                    reported: false,
                  };
                  failures.current.set(key, failure);
                  // A failed load is no longer ready, even if not currently
                  // needed. Recovery is a separate, live authority check.
                  forIncoming.onLoading(cloud.id);
                  considerFailure(key, failure);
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
          timelinePlacement={!!timelineVisibility}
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
