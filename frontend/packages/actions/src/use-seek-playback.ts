"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useEditorActions } from "./actions-provider";
import { useSceneWriteGuard } from "./use-scene-write-guard";
export function useSeekPlayback() {
  const { trajectory } = useDisplayedTrajectory();
  const actions = useEditorActions();
  const allowed = useSceneWriteGuard();
  return (position: number) => {
    if (!allowed()) return;
    const clock = getProjectClock(trajectory ?? null);
    actions.setPlaybackFrame(
      clock.frameAt(clock.secondsAtLegacyProgress(position)),
    );
  };
}
