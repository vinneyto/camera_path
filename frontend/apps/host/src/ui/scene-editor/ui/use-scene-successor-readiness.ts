import type {
  ScenePresentation,
  SceneReviewBase,
} from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { SceneSurfaceReady } from "@camera-path/scene-runtime/surface";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { useThree } from "@react-three/fiber";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { readViewportTimelineVisibility } from "./read-viewport-timeline-visibility";
import { resolveViewportTimelineVisibility } from "@camera-path/scene-runtime/viewport/resolve-viewport-timeline-visibility";
import { composeTimelinePresentation } from "@camera-path/trajectory-math";
import { evaluateTimelineVisibility } from "@camera-path/trajectory-math/lib/evaluate-timeline-visibility";
import { readScenePanorama } from "@camera-path/scene-runtime/viewport/read-scene-panorama";
import { areSceneAssetsReady } from "./are-scene-assets-ready";

const EMPTY_BOUNDS = {};

/** Stage only the exact successor; retain the native draw owner's clock. */
export function useSceneSuccessorReadiness({
  projectId,
  successor,
  canonicalBase,
  canonicalEtag,
  canonicalObjects,
  replacementObjects,
  authoritativeTrajectory,
  assetBounds,
  panoramas,
  successorCurrent,
}: {
  projectId: string;
  successor?: ScenePresentation;
  canonicalBase?: SceneReviewBase;
  canonicalEtag?: string | null;
  canonicalObjects?: readonly SceneObject[];
  replacementObjects?: readonly SceneObject[];
  authoritativeTrajectory?: CompiledTrajectory;
  assetBounds: ReadonlyMap<
    ScenePresentation,
    Record<string, SceneSurfaceReady["bounds"]>
  >;
  panoramas: ReadonlyMap<ScenePresentation, { owner: string }>;
  successorCurrent: boolean;
}) {
  const store = useEditorStoreApi();
  const invalidate = useThree((s) => s.invalidate);
  const successorBounds = successor && assetBounds.get(successor);
  const {
    source: successorVisibilitySource,
    malformed: malformedSuccessorVisibility,
  } = useMemo(() => {
    let malformed = false;
    const source =
      successor && canonicalBase?.etag === canonicalEtag
        ? readViewportTimelineVisibility({
            projectId,
            etag: canonicalEtag,
            saved: canonicalBase?.objects,
            displayed: replacementObjects,
            presentation: successor,
            trajectory: authoritativeTrajectory,
            bounds: successorBounds,
            onMalformed: () => {
              malformed = true;
            },
          })
        : undefined;
    return { source, malformed };
  }, [
    authoritativeTrajectory,
    canonicalBase,
    canonicalEtag,
    projectId,
    replacementObjects,
    successor,
    successorBounds,
  ]);
  const tracksStagedVisibility = !!successorVisibilitySource;
  // Only a staged timeline candidate needs React to follow seeks. The drawn
  // side still reads the clock directly at native submission.
  const subscribeStagedElapsed = useCallback(
    (notify: () => void) =>
      tracksStagedVisibility ? store.subscribe(notify) : () => {},
    [store, tracksStagedVisibility],
  );
  const stagedElapsed = useSyncExternalStore(
    subscribeStagedElapsed,
    () => (tracksStagedVisibility ? store.getState().playback.elapsed : 0),
    () => 0,
  );
  function sampleStagedVisibility(elapsedSeconds: number) {
    if (!successorVisibilitySource) return;
    return resolveViewportTimelineVisibility(
      successorVisibilitySource.objects,
      composeTimelinePresentation(
        evaluateTimelineVisibility(successorVisibilitySource, elapsedSeconds) ??
          [],
      ),
    );
  }
  function readSuccessorPanorama(visibility?: ReadonlyMap<string, boolean>) {
    return successor
      ? readScenePanorama(
          replacementObjects,
          successor,
          canonicalObjects,
          undefined,
          visibility,
        )
      : undefined;
  }
  const stagedVisibility = sampleStagedVisibility(stagedElapsed);
  const successorPanorama = readSuccessorPanorama(stagedVisibility);
  function successorAssetsReady(visibility?: ReadonlyMap<string, boolean>) {
    const required = readSuccessorPanorama(visibility);
    return (
      !!successor &&
      areSceneAssetsReady(
        successor,
        assetBounds.get(successor) ?? EMPTY_BOUNDS,
        !!required &&
          required.owner === successorPanorama?.owner &&
          panoramas.get(successor)?.owner === required.owner,
        visibility,
      )
    );
  }
  const successorReady =
    successorCurrent && successorAssetsReady(stagedVisibility);
  useLayoutEffect(() => {
    if (successorReady) invalidate();
  }, [invalidate, successor, successorReady]);
  const [takeover, setTakeover] = useState<{
    successor: ScenePresentation;
    panoramaOwner?: string;
  }>();
  if (takeover && takeover.successor !== successor) setTakeover(undefined);
  const showingSuccessor =
    successorReady &&
    takeover?.successor === successor &&
    takeover?.panoramaOwner === successorPanorama?.owner;
  return {
    successorVisibilitySource,
    malformedSuccessorVisibility,
    stagedVisibility,
    successorPanorama,
    successorAssetsReady,
    sampleStagedVisibility,
    showingSuccessor,
    setTakeover,
  };
}
