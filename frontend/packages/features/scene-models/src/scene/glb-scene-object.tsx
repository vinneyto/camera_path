"use client";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import type {
  GaussianCloudLoadProgress,
  SceneSurfaceBounds,
} from "@camera-path/scene-runtime/surface";
import type { ObserveApplyRendererRetirement } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Vector3 } from "three";
import { CloudLoadingRing } from "./cloud-loading-ring";
import { GlbSurface } from "./glb-surface";
import { sceneModelSourceKey } from "@camera-path/types/scene-model-source-key";
import {
  useReportMeshBounds,
  type MeshSceneObjectProps,
} from "./use-report-mesh-bounds";

type GlbLoad = Readonly<{
  fileKey: string;
  url: MeshSceneObjectProps["cloud"]["download_url"];
  retry?: object;
  scope?: object;
  retirement: AbortController;
}>;
function createLoad(
  fileKey: string,
  url: GlbLoad["url"],
  retry?: object,
  scope?: object,
): GlbLoad {
  return { fileKey, url, retry, scope, retirement: new AbortController() };
}

export function GlbSceneObject({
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
  focusOutside,
  boundsSource,
  meshBoundsBeforeFrame,
  retry,
  loadScope,
  isLoadCurrent,
  canReportLoad,
  observePublishedRetirement,
  publishedLoad,
  commentPlacementOccluder,
  onReady,
  onLoading,
  onError,
  onProgress,
  raycastable,
  commentOnly,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onPointerOut,
  onPointerCancel,
}: Omit<MeshSceneObjectProps, "onError"> & {
  onError?: (error: Error, transferred?: boolean) => void;
  loadScope?: object;
  isLoadCurrent?: () => boolean;
  canReportLoad?: () => boolean;
  observePublishedRetirement?: ObserveApplyRendererRetirement;
  publishedLoad?: {
    scope: object;
    retry?: object;
    rendererCurrent: () => boolean;
    canTransfer?: () => boolean;
    observeRetirement?: ObserveApplyRendererRetirement;
  };
}) {
  const fileKey = sceneModelSourceKey(cloud);
  const immutableFileKey =
    cloud.library_asset_id && cloud.library_asset_file_id ? fileKey : undefined;
  const url = cloud.download_url;
  const [load, setLoad] = useState(() =>
    createLoad(fileKey, url, retry, loadScope),
  );
  const [result, setResult] = useState<{
    load: GlbLoad;
    bounds?: SceneSurfaceBounds;
    error?: Error;
  }>();
  const [published, setPublished] = useState<GlbLoad>();
  const [enrollment, setEnrollment] = useState<{
    load: GlbLoad;
    scope?: object;
    retry?: object;
    rendererCurrent?: () => boolean;
    observeRetirement?: ObserveApplyRendererRetirement;
  }>();
  const settled = result?.load === load ? result : undefined;
  // Only an already reported, attached mesh may survive a change of retry
  // generation. A decode waiting for its bounds effect is still provisional.
  const publishedMesh = !!settled?.bounds && published === load;
  const changedFile = load.fileKey !== fileKey || !!load.url !== !!url;
  const enrolled = enrollment?.load === load ? enrollment : undefined;
  const recipient = enrolled ?? load;
  const { scope } = recipient;
  const changedRetry = retry !== recipient.retry;
  const publishing =
    !loadScope &&
    !retry &&
    !changedFile &&
    !!immutableFileKey &&
    !!url &&
    !!scope &&
    publishedLoad?.scope === scope &&
    publishedLoad.retry === recipient.retry
      ? publishedLoad
      : undefined;
  // First enrollment changes the recipient, not the producer. A nonempty URL
  // rotation is only a lease renewal for an exact immutable asset/file pair;
  // the surface still checks its original read authority and current lease.
  const sameSource =
    load.url === url || (immutableFileKey !== undefined && !!load.url && !!url);
  if (
    !changedFile &&
    !changedRetry &&
    !enrolled &&
    !scope &&
    loadScope &&
    sameSource
  )
    setEnrollment({ load, scope: loadScope, retry });
  else if (
    changedFile ||
    (!publishedMesh && !publishing && (changedRetry || scope !== loadScope))
  )
    setLoad(createLoad(fileKey, url, retry, loadScope));
  const currentLoad = useRef<{
    load: GlbLoad;
    allowed?: () => boolean;
    rendererCurrent?: () => boolean;
    stopWatching?: () => void;
    onProgress?: MeshSceneObjectProps["onProgress"];
  }>(undefined);
  // The pending producer keeps its token; only the committed recipient and
  // its authority check are updated on the eligible enrollment.
  useLayoutEffect(() => {
    const retirement = load.retirement.signal;
    function retire() {
      if (retirement.aborted) return;
      load.retirement.abort();
      setResult((current) => (current?.load === load ? undefined : current));
    }
    // Keep an unfinished transfer tied to the exact admitted renderer, not
    // the latest React recipient. A previously reported mesh is ordinary data.
    let rendererCurrent = publishedMesh ? undefined : enrolled?.rendererCurrent;
    let observeRetirement =
      enrolled?.observeRetirement ?? observePublishedRetirement;
    if (publishing) {
      // Renderer/read authority can retire after render. Resolve the one-time
      // transfer before layout bounds and passive load callbacks can report.
      /* eslint-disable react-hooks/set-state-in-effect -- commit-time authority check before accepting an existing producer */
      if (!publishedMesh && !publishing.rendererCurrent()) retire();
      if (publishing.canTransfer?.() !== false || retirement.aborted) {
        if (!publishedMesh) {
          rendererCurrent = publishing.rendererCurrent;
          observeRetirement = publishing.observeRetirement;
        }
        // A retired producer still consumes this transfer of ownership. Do
        // not treat clearing its scope as a request to start a new load.
        setEnrollment({ load, rendererCurrent, observeRetirement });
      } else if (!publishedMesh) {
        setLoad(createLoad(fileKey, url, retry, loadScope));
        return;
      }
      /* eslint-enable react-hooks/set-state-in-effect */
    }
    let unsubscribe =
      !publishedMesh && !settled?.error && !retirement.aborted
        ? observeRetirement?.(retire)
        : undefined;
    function stopWatching() {
      retirement.removeEventListener("abort", stopWatching);
      unsubscribe?.();
      unsubscribe = undefined;
    }
    if (retirement.aborted) stopWatching();
    else if (unsubscribe)
      retirement.addEventListener("abort", stopWatching, { once: true });
    currentLoad.current = {
      load,
      allowed: isLoadCurrent,
      rendererCurrent,
      stopWatching,
      onProgress,
    };
    return () => {
      stopWatching();
      currentLoad.current = undefined;
    };
  }, [
    load,
    isLoadCurrent,
    onProgress,
    enrolled?.rendererCurrent,
    enrolled?.observeRetirement,
    observePublishedRetirement,
    settled?.error,
    publishing,
    publishedMesh,
    fileKey,
    url,
    retry,
    loadScope,
  ]);
  function ownsLoad() {
    const active = currentLoad.current;
    return (
      active?.load === load &&
      !load.retirement.signal.aborted &&
      active.allowed?.() !== false &&
      active.rendererCurrent?.() !== false
    );
  }
  const bounds = settled?.bounds ?? null;
  const [progress, setProgress] = useState<GaussianCloudLoadProgress | null>(
    null,
  );
  useReportMeshBounds(bounds, {
    id: cloud.id,
    worldMatrix,
    effectiveVisible,
    boundsSource,
    meshBoundsBeforeFrame,
    onReady: (surface) => {
      if (!ownsLoad() || canReportLoad?.() === false) return;
      currentLoad.current?.stopWatching?.();
      setPublished(load);
      onReady?.(surface);
    },
  });
  const reportedTransferredFailure = useRef<GlbLoad>(undefined);
  const notifyFailure = useEffectEvent(() => {
    if (!settled?.error || !ownsLoad() || canReportLoad?.() === false) return;
    const transferred = !loadScope && !!currentLoad.current?.rendererCurrent;
    if (transferred) {
      if (reportedTransferredFailure.current === load) return;
      reportedTransferredFailure.current = load;
    }
    onError?.(settled.error, transferred);
  });
  useEffect(() => {
    notifyFailure();
  }, [settled, boundsSource]);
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
        editable={transformEditable && effectiveVisible && bounds !== null}
        hoverable={hoverable && (effectiveVisible || timelinePlacement)}
        selectable={selectable && (effectiveVisible || timelinePlacement)}
        visible={effectiveVisible}
      >
        {({ selected }) => (
          <GlbSurface
            fileKey={immutableFileKey}
            sceneObjectId={cloud.id}
            url={cloud.download_url}
            load={load}
            retirementSignal={load.retirement.signal}
            isLoadCurrent={ownsLoad}
            selected={selected}
            focusOutside={focusOutside}
            onReady={({ bounds }) => {
              if (!ownsLoad()) return;
              setResult({ load, bounds });
            }}
            onLoading={() => {
              if (!ownsLoad()) return;
              setResult(undefined);
              setProgress(null);
              onLoading?.();
            }}
            onError={(error) => {
              if (!ownsLoad()) return;
              setResult({ load, error });
            }}
            onProgress={(progress) => {
              if (!ownsLoad()) return;
              setProgress(progress);
              currentLoad.current?.onProgress?.(progress);
            }}
            raycastable={raycastable}
            commentOnly={commentOnly}
            onSurfacePointerDown={onSurfacePointerDown}
            onSurfacePointerMove={onSurfacePointerMove}
            onSurfacePointerUp={onSurfacePointerUp}
            onPointerOut={onPointerOut}
            onPointerCancel={onPointerCancel}
          />
        )}
      </SceneObjectInteractor>
      {!suppressLoadingRing &&
        effectiveVisible &&
        !bounds &&
        !settled?.error && (
          <CloudLoadingRing
            position={new Vector3()
              .setFromMatrixPosition(worldMatrix)
              .toArray()}
            progress={progress}
          />
        )}
    </>
  );
}
