"use client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useSceneModels } from "@camera-path/api/resources";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
  useProjectId,
  useSceneInteraction,
  useSceneReviewActive,
} from "@camera-path/store";

import {
  useEditorActions,
  useSceneObjectActionMutation,
  useSceneObjectTransform,
} from "@camera-path/actions";
import type { SceneSurfaceReady } from "@camera-path/scene-runtime/surface";
import { SurfaceTargetRing } from "@camera-path/scene-runtime/three/surface-target-ring";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useSurfaceEvents } from "@camera-path/scene-runtime/viewport/use-surface-events";
import { useDisplayedSceneGroupScope } from "@camera-path/scene-runtime/viewport/use-displayed-scene-group-scope";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { SceneObject } from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { resolveInitialSceneBounds } from "../lib/resolve-initial-scene-bounds";
import { SceneClouds } from "./scene-clouds";
import { useCloudPlacementInteraction } from "./use-cloud-placement-interaction";
import { useCloudPlacementRaycast } from "./use-cloud-placement-raycast";
import { useSceneEdits } from "./use-scene-edits";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { sameSceneModelGeometry } from "@camera-path/types/same-scene-model-geometry";
import { isCanonicalGroupSelection } from "./is-canonical-group-selection";
import { sceneModelSourceKey } from "@camera-path/types/scene-model-source-key";
import { SceneLightsContent } from "./scene-lights-content";
import { ExplodedGroupHandle } from "./exploded-group-handle";
import { useExplodedGroup } from "./use-exploded-group";
const EMPTY: SceneObject[] = [];
export function SceneModels() {
  const query = useSceneModels();
  const sceneObjects = query.data?.data ?? EMPTY;
  const services = useSceneServices();
  const review = useSceneReviewActive();
  const after = services.reviewAfter;
  const capture = services.capturePresentation;
  const presented = after ?? capture;
  const handoff = services.applyHandoff;
  const successor = handoff?.successor;
  const successorObjects = handoff?.successorObjects;
  // SceneClouds memoizes world matrices by this identity; changing it on local
  // renders would report bounds again and trigger another render.
  const clouds = useMemo(
    () => sceneObjects.filter((object) => !object.light && !object.skybox),
    [sceneObjects],
  );
  const displayed = services.renderObjects ?? sceneObjects;
  const { selectedObjectId, additionalObjectIds, groupPath } =
    useSceneInteraction();
  const scope = useDisplayedSceneGroupScope(
    displayed,
    !review && !capture && !handoff,
  );
  const displayedClouds = useMemo(
    () =>
      displayed === sceneObjects
        ? clouds
        : displayed.filter((object) => !object.light && !object.skybox),
    [displayed, sceneObjects, clouds],
  );
  const canonicalById = useMemo(
    () => new Map(sceneObjects.map((object) => [object.id, object])),
    [sceneObjects],
  );
  const displayedById = useMemo(
    () => new Map(displayed.map((object) => [object.id, object])),
    [displayed],
  );
  const heldBase = handoff?.heldBase?.objects;
  const heldById = useMemo(
    () => heldBase && new Map(heldBase.map((cloud) => [cloud.id, cloud])),
    [heldBase],
  );
  const preparedById = useMemo(
    () =>
      successorObjects &&
      new Map(
        successorObjects
          .filter((object) => !object.light && !object.skybox)
          .map((cloud) => [cloud.id, cloud]),
      ),
    [successorObjects],
  );
  const preparedClouds = useMemo(
    () => preparedById && [...preparedById.values()],
    [preparedById],
  );
  function canonicalGeometry(id: string) {
    return (
      !review &&
      !handoff &&
      sameSceneModelGeometry(
        id,
        canonicalById,
        displayedById,
        (id) => !after?.recreatedIds?.has(id),
      )
    );
  }
  const editor = useAuth().canEdit;
  const canEdit = editor && !review && services.canEdit;
  const heldDisplay = !!after && editor && !services.canEdit && !review;
  const mode = useCameraState().cameraMode;
  const tool = useEditorTool();
  const mobile = useMobileScene();
  const { playing } = usePlaybackState();
  const canPickMobilePoint =
    mobile &&
    canEdit &&
    (!playing || mode === "trajectory") &&
    tool.activeTool === null;
  const canPickDesktopComment =
    !mobile && canEdit && !playing && tool.activeTool === "comment";
  const viewport = useViewportServices();
  const { setGroupPresentationOffsets } = viewport;
  const surfaceEvents = useSurfaceEvents();
  const projectId = useProjectId();
  const { captureGroupCommentPlacement } = useEditorActions();
  const action = useSceneObjectActionMutation();
  const { readCommentPreviewHit } = useEditorActions();
  const nativeSceneRevision = /^"(\d+)"$/.exec(
    query.data?.headers.get("ETag") ?? "",
  )?.[1];
  const transform = useSceneObjectTransform(
    nativeSceneRevision === undefined ? -1 : Number(nativeSceneRevision),
  );
  const draft = transform.preview;
  // Comments inspect the displayed surface and store the inverse-mapped point.
  // Other authoring tools still work against the assembled scene.
  const exploded = useExplodedGroup(
    displayed,
    scope,
    scope?.path ?? groupPath,
    services.renderedSurfaceBounds ?? services.surfaceBounds,
    services.interactive &&
      !mobile &&
      !playing &&
      mode === "orbit" &&
      (tool.activeTool === null || tool.activeTool === "comment") &&
      !tool.pendingCloud &&
      !draft &&
      !transform.pending,
  );
  useLayoutEffect(() => {
    setGroupPresentationOffsets(exploded.offsets);
  }, [setGroupPresentationOffsets, exploded.offsets]);
  useLayoutEffect(
    () => () => setGroupPresentationOffsets(undefined),
    [setGroupPresentationOffsets],
  );
  const litObjects =
    draft && !capture && canonicalGeometry(draft.id)
      ? displayed.map((object) =>
          object.id === draft.id ? { ...object, ...draft.transform } : object,
        )
      : displayed;
  const placement = useCloudPlacementInteraction({
    clouds,
    onPlace: async (assetId, position, review) => {
      if (action.isPending || !canEdit || playing || mode !== "orbit")
        return false;
      const result = await action.mutateAsync({
        type: "add",
        assetId,
        position,
        review,
      });
      return result.status === 201 ? result.data : false;
    },
  });
  function resourceKeyForCloud(
    cloud: SceneObject,
    canonical: SceneObject | undefined,
    presentation?: typeof after,
  ) {
    if (
      presentation &&
      (!canonical ||
        presentation.recreatedIds?.has(cloud.id) ||
        sceneModelSourceKey(canonical) !== sceneModelSourceKey(cloud))
    )
      return JSON.stringify([
        "review",
        cloud.project_id,
        cloud.id,
        presentation.draftPlacements?.get(cloud.id) ?? null,
      ]);
    return placement.resourceKeyForCloud(cloud.id);
  }
  const raycast = useCloudPlacementRaycast(
    canEdit && mode === "orbit" && tool.pendingCloud !== null,
    placement,
  );
  useSceneEvent("controlsChange", () => placement.handleControlsChange());
  const initial = useRef<readonly string[] | null>(null);
  const interrupted = useRef(false);
  const framed = useRef(false);
  const ready = useRef(new Map<string, SceneSurfaceReady["bounds"]>());
  const errors = useRef(new Set<string>());
  useSceneEdits({
    models: query.data,
    placement,
    raycast,
    transform,
    isReady: (id) =>
      !capture &&
      canonicalGeometry(id) &&
      scope?.selectionId(id) === id &&
      !additionalObjectIds.length &&
      ready.current.has(id),
    isBusy: action.isPending,
    writable: services.canEdit && services.interactive && !services.viewer,
  });
  const errorMessages = useRef(new Map<string, string>());
  const [revision, setRevision] = useState(0);
  useSceneEvent("controlsStart", () => {
    interrupted.current = true;
  });
  const frameInitial = useEffectEvent(() => {
    if (
      !!review ||
      !!capture ||
      !!handoff ||
      !query.isSuccess ||
      mode !== "orbit" ||
      interrupted.current ||
      framed.current
    )
      return;
    initial.current ??= clouds.filter((c) => !c.group).map((c) => c.id);
    if (!initial.current.length) return;
    const transforms = resolveSceneObjectTransforms(clouds);
    const visible = clouds.filter(
      (c) => !c.group && transforms.get(c.id)!.visible,
    );
    const current = new Set(visible.map((c) => c.id));
    const pending = new Map(
      visible.map((c) => [
        c.id,
        {
          center: transforms.get(c.id)!.matrix.elements.slice(12, 15) as Vec3,
          radius: 0.3,
          min: transforms
            .get(c.id)!
            .matrix.elements.slice(12, 15)
            .map((v) => v - 0.3) as Vec3,
          max: transforms
            .get(c.id)!
            .matrix.elements.slice(12, 15)
            .map((v) => v + 0.3) as Vec3,
        },
      ]),
    );
    const bounds = resolveInitialSceneBounds(
      initial.current,
      current,
      ready.current,
      errors.current,
      pending,
    );
    if (bounds) services.frame(bounds);
    if (
      initial.current.every(
        (id) =>
          !current.has(id) || ready.current.has(id) || errors.current.has(id),
      )
    )
      framed.current = true;
  });
  useLayoutEffect(
    () => frameInitial(),
    [clouds, mode, query.isSuccess, revision, review, capture, handoff],
  );
  useEffect(() => {
    const ids = clouds.filter((c) => !c.group).map((c) => c.id);
    for (const cloud of clouds) {
      if (cloud.group || ready.current.has(cloud.id)) continue;
      const error = errorMessages.current.get(cloud.id);
      viewport.setMessage(`scene-models.${cloud.id}`, {
        text: `${cloud.name}: ${error ?? "Loading…"}`,
        error: !!error,
        visuallyHidden: !error,
      });
    }
    return () => {
      for (const id of ids) viewport.setMessage(`scene-models.${id}`, null);
    };
  }, [clouds, viewport]);
  const report = services.reportBounds;
  useEffect(() => {
    const resources = ready.current;
    for (const [id, bounds] of resources) report(id, bounds);
    return () => {
      for (const id of resources.keys()) report(id, null);
    };
  }, [report]);
  useEffect(() => {
    const current = new Set(clouds.map((c) => c.id));
    for (const id of errors.current) {
      if (!current.has(id)) {
        errors.current.delete(id);
        errorMessages.current.delete(id);
      }
    }
    for (const id of ready.current.keys())
      if (!current.has(id)) {
        ready.current.delete(id);
        report(id, null);
      }
  }, [clouds, report]);
  const error = transform.error ?? action.error ?? query.error;
  useEffect(() => {
    viewport.setMessage(
      "scene-models.error",
      error ? { text: error.message, error: true } : null,
    );
    return () => viewport.setMessage("scene-models.error", null);
  }, [viewport, error]);
  return (
    <>
      <SceneClouds
        clouds={displayedClouds}
        timelineVisibility={services.timelineVisibility}
        scope={scope ?? undefined}
        explodedOffsets={exploded.offsets}
        desktopCameraCommentRevision={
          canPickDesktopComment && mode === "trajectory"
            ? () => {
                const revision = Number(nativeSceneRevision);
                return Number.isSafeInteger(revision) &&
                  revision === getLatestObservedProjectRevision(projectId)
                  ? revision
                  : undefined;
              }
            : undefined
        }
        groupCommentPlacement={
          scope?.activeGroupId && (canPickDesktopComment || canPickMobilePoint)
            ? () =>
                !draft && !transform.pending
                  ? captureGroupCommentPlacement(
                      scope.path,
                      after,
                      sceneObjects,
                      () =>
                        nativeSceneRevision !== undefined &&
                        Number(nativeSceneRevision) ===
                          getLatestObservedProjectRevision(projectId),
                      viewport.frameCapture.capturePresentedRenderer(),
                    )
                  : undefined
            : undefined
        }
        selectedGroupId={additionalObjectIds.length ? null : selectedObjectId}
        transformGroupEditable={
          !!scope &&
          !!selectedObjectId &&
          !!canonicalById.get(selectedObjectId)?.group &&
          isCanonicalGroupSelection(
            scope.path,
            selectedObjectId,
            sceneObjects,
            displayed,
            canonicalGeometry,
          )
        }
        boundsSource={presented}
        publishedApply={services.publishedApply}
        meshBoundsBeforeFrame={services.meshBoundsBeforeFrame}
        interactionDisabled={!!review || !!capture || !!handoff || heldDisplay}
        preparing={
          successor && preparedClouds && preparedById
            ? {
                clouds: preparedClouds,
                boundsSource: successor,
                effectiveVisibility: handoff?.successorVisibility,
                retry: handoff?.assetRetry,
                canReport: handoff?.canReportSuccessorModels,
                canFinishPublished: handoff?.canFinishPublishedModels,
                observePublishedRetirement:
                  handoff?.observePublishedModelRetirement,
                canRecover: handoff?.canRecoverSuccessorModel,
                resourceKeyForCloud: (id) =>
                  resourceKeyForCloud(
                    preparedById.get(id)!,
                    canonicalById.get(id),
                    successor,
                  ),
                onReady: (id, surface) =>
                  services.reportPresentationBounds?.(
                    successor,
                    id,
                    surface.bounds,
                  ),
                onLoading: (id) =>
                  services.reportPresentationBounds?.(successor, id, null),
                onError: (id, error) =>
                  services.failReview?.(successor, error, preparedById.get(id)),
              }
            : undefined
        }
        canonicalGeometry={canonicalGeometry}
        occludeCommentPlacement={canPickMobilePoint || canPickDesktopComment}
        previewCommentHit={after && ((id) => readCommentPreviewHit(after, id))}
        previewCommentSurfaces={after?.commentSurfaces}
        transformInteraction={
          review || capture || heldDisplay ? undefined : transform
        }
        transformEditable={
          !exploded.inspecting &&
          canEdit &&
          mode === "orbit" &&
          (tool.activeTool === null || tool.activeTool === "object-transform")
        }
        preview={
          canEdit && mode === "orbit" && !capture && !handoff
            ? placement.preview
            : null
        }
        placed={review || capture || handoff ? null : placement.placed}
        resourceKeyForCloud={(id) =>
          resourceKeyForCloud(
            displayedById.get(id)!,
            (heldById ?? canonicalById).get(id),
            after,
          )
        }
        interactive={
          canPickMobilePoint ||
          canPickDesktopComment ||
          (mode === "orbit" && tool.activeTool === "cloud")
        }
        surfaceEvents={
          canPickMobilePoint
            ? { onSurfacePointerDown: surfaceEvents.onSurfacePointerDown }
            : canPickDesktopComment ||
                (canEdit && mode === "orbit" && tool.activeTool !== "cloud")
              ? surfaceEvents
              : {}
        }
        onReady={(id, surface) => {
          if (presented)
            services.reportPresentationBounds?.(presented, id, surface.bounds);
          if (!canonicalGeometry(id)) return;
          if (!review) placement.finishPlacement(id);
          ready.current.set(id, surface.bounds);
          errors.current.delete(id);
          errorMessages.current.delete(id);
          report(id, surface.bounds);
          viewport.setMessage(`scene-models.${id}`, null);
          setRevision((n) => n + 1);
        }}
        onLoading={(id) => {
          if (presented)
            services.reportPresentationBounds?.(presented, id, null);
          if (!canonicalGeometry(id)) return;
          ready.current.delete(id);
          errors.current.delete(id);
          errorMessages.current.delete(id);
          report(id, null);
          const cloud = clouds.find((c) => c.id === id);
          viewport.setMessage(`scene-models.${id}`, {
            text: `${cloud?.name ?? id}: Loading…`,
            visuallyHidden: true,
          });
        }}
        onError={(id, error, kind) => {
          if (kind === "hidden-published-glb") {
            // This terminal outcome belongs to the saved owner, not to the
            // remaining proposal or its already-admitted visible bounds.
            if (!canonicalGeometry(id)) return;
          } else {
            if (presented)
              services.reportPresentationBounds?.(presented, id, null, "error");
            if (after && !canonicalGeometry(id))
              return services.failReview?.(after, error, displayedById.get(id));
          }
          ready.current.delete(id);
          errors.current.add(id);
          errorMessages.current.set(id, error.message);
          report(id, null);
          viewport.setMessage(`scene-models.${id}`, {
            text: `${clouds.find((c) => c.id === id)?.name ?? id}: ${error.message}`,
            error: true,
          });
          setRevision((n) => n + 1);
        }}
      />
      <SceneLightsContent objects={litObjects} />
      {exploded.center && tool.activeTool === null && (
        <ExplodedGroupHandle
          key={exploded.generation}
          center={exploded.center}
          offset={exploded.offset}
          onPose={exploded.setPose}
        />
      )}
      {!review &&
        !capture &&
        !handoff &&
        ((canEdit && mode === "orbit" && placement.preview) ||
          placement.placed) && (
          <Suspense fallback={null}>
            <SurfaceTargetRing
              position={(placement.placed ?? placement.preview)!.hit.position}
            />
          </Suspense>
        )}
    </>
  );
}
