"use client";
import { useEditorActions } from "@camera-path/actions";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { usePlaybackState } from "@camera-path/store";
import type { PlaybackTrajectory } from "@camera-path/types/timeline-views";
import { getProjectClock } from "@camera-path/trajectory-math";

export function useTrajectoryPlayback(trajectory: PlaybackTrajectory | null) {
  const clock = getProjectClock(trajectory);
  const { elapsed, playing } = usePlaybackState();
  const { setPlaybackFrame, setPlaying } = useEditorActions();
  const allowed = useSceneWriteGuard();

  function seek(seconds: number) {
    if (allowed()) setPlaybackFrame(clock.frameAt(seconds));
  }
  function toggle() {
    if (!allowed()) return;
    if (!playing && elapsed >= clock.duration) seek(0);
    setPlaying(!playing);
  }
  return {
    duration: clock.duration,
    elapsed: clock.frameAt(elapsed).elapsed,
    playing,
    seek,
    toggle,
  };
}
