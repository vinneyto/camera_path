"use client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useDisplayedSceneModels } from "@camera-path/api/resources/use-displayed-scene-models";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";

import {
  useSceneObjectActionMutation,
  useSceneObjectTransform,
} from "@camera-path/actions";
import type { SceneSurfaceReady } from "@camera-path/scene-runtime/surface";
import { SurfaceTargetRing } from "@camera-path/scene-runtime/three/surface-target-ring";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useSurfaceEvents } from "@camera-path/scene-runtime/viewport/use-surface-events";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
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
import { HistoricalSceneModels } from "./historical-scene-models";
import { SceneClouds } from "./scene-clouds";
import { useCloudPlacementInteraction } from "./use-cloud-placement-interaction";
import { useCloudPlacementRaycast } from "./use-cloud-placement-raycast";
import { useSceneEdits } from "./use-scene-edits";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
export function SceneModels() {
  const {
    scene: query,
    objects: sceneObjects,
    previewing,
  } = useDisplayedSceneModels();
  // SceneClouds memoizes world matrices by this identity; changing it on local
  // renders would report bounds again and trigger another render.
  const clouds = useMemo(
    () => sceneObjects.filter((object) => !object.light && !object.skybox),
    [sceneObjects],
  );
  const canEdit = useAuth().canEdit && !previewing;
  const mode = useCameraState().cameraMode;
  const tool = useEditorTool();
  const mobile = useMobileScene();
  const { playing } = usePlaybackState();
  const canPickMobilePoint =
    mobile && canEdit && !playing && tool.activeTool === null;
  const canPickDesktopComment =
    !mobile && canEdit && !playing && tool.activeTool === "comment";
  const services = useSceneServices();
  const viewport = useViewportServices();
  const surfaceEvents = useSurfaceEvents();
  const action = useSceneObjectActionMutation();
  const transform = useSceneObjectTransform();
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
    isReady: (id) => ready.current.has(id),
    isBusy: action.isPending,
    writable:
      !previewing &&
      services.canEdit &&
      services.interactive &&
      !services.viewer,
  });
  const errorMessages = useRef(new Map<string, string>());
  const [revision, setRevision] = useState(0);
  const report = services.reportBounds;
  // Only callbacks from the mounted live renderer can register canonical bounds.
  const renderer = useMemo(() => ({ previewing }), [previewing]);
  const liveRenderer = useRef<typeof renderer | null>(null);
  useLayoutEffect(() => {
    if (renderer.previewing) return;
    liveRenderer.current = renderer;
    const resources = ready.current;
    const failures = errors.current;
    const messages = errorMessages.current;
    return () => {
      liveRenderer.current = null;
      for (const id of resources.keys()) report(id, null);
      resources.clear();
      failures.clear();
      messages.clear();
    };
  }, [renderer, report]);
  useSceneEvent("controlsStart", () => {
    interrupted.current = true;
  });
  const frameInitial = useEffectEvent(() => {
    if (
      !query.isSuccess ||
      previewing ||
      mode !== "orbit" ||
      interrupted.current ||
      framed.current
    )
      return;
    initial.current ??= clouds.map((c) => c.id);
    if (!initial.current.length) return;
    const transforms = resolveSceneObjectTransforms(clouds);
    const visible = clouds.filter((c) => transforms.get(c.id)!.visible);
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
    [clouds, mode, previewing, query.isSuccess, revision],
  );
  useEffect(() => {
    if (previewing) return;
    const ids = clouds.map((c) => c.id);
    for (const cloud of clouds) {
      if (ready.current.has(cloud.id)) continue;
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
  }, [clouds, previewing, viewport]);
  useEffect(() => {
    if (previewing) return;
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
  }, [clouds, previewing, report]);
  const error = transform.error ?? action.error ?? query.error;
  useEffect(() => {
    viewport.setMessage(
      "scene-models.error",
      error ? { text: error.message, error: true } : null,
    );
    return () => viewport.setMessage("scene-models.error", null);
  }, [viewport, error]);
  if (previewing)
    return <HistoricalSceneModels clouds={clouds} objects={sceneObjects} />;
  return (
    <>
      <SceneClouds
        clouds={clouds}
        transformInteraction={transform}
        transformEditable={
          canEdit &&
          mode === "orbit" &&
          (tool.activeTool === null || tool.activeTool === "object-transform")
        }
        preview={canEdit && mode === "orbit" ? placement.preview : null}
        placed={placement.placed}
        resourceKeyForCloud={placement.resourceKeyForCloud}
        interactive={
          mode === "orbit" &&
          (canPickMobilePoint ||
            canPickDesktopComment ||
            tool.activeTool === "cloud")
        }
        surfaceEvents={
          canEdit && mode === "orbit" && tool.activeTool !== "cloud"
            ? canPickMobilePoint
              ? { onSurfacePointerDown: surfaceEvents.onSurfacePointerDown }
              : surfaceEvents
            : {}
        }
        onReady={(id, surface) => {
          if (liveRenderer.current !== renderer) return;
          placement.finishPlacement(id);
          ready.current.set(id, surface.bounds);
          errors.current.delete(id);
          errorMessages.current.delete(id);
          report(id, surface.bounds);
          viewport.setMessage(`scene-models.${id}`, null);
          setRevision((n) => n + 1);
        }}
        onLoading={(id) => {
          if (liveRenderer.current !== renderer) return;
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
        onError={(id, error) => {
          if (liveRenderer.current !== renderer) return;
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
      {((canEdit && mode === "orbit" && placement.preview) ||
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
