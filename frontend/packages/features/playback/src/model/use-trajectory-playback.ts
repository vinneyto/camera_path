"use client";
import { useEditorActions } from "@camera-path/actions";
import type { TimelineAvailability } from "@camera-path/actions/use-displayed-timeline";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { usePlaybackState } from "@camera-path/store";
import type { PlaybackTrajectory } from "@camera-path/types/timeline-views";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useLayoutEffect, useRef } from "react";

export function useTrajectoryPlayback(
  trajectory: PlaybackTrajectory | null,
  availability: TimelineAvailability,
) {
  const clock = getProjectClock(trajectory);
  const { elapsed, playing } = usePlaybackState();
  const { setPlaybackFrame, setPlaying } = useEditorActions();
  const allowed = useSceneWriteGuard();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const canDispatch = () =>
    mounted.current && availability === "present" && allowed();
  function seek(seconds: number) {
    if (canDispatch()) setPlaybackFrame(clock.frameAt(seconds));
  }
  function pause() {
    if (mounted.current && allowed()) setPlaying(false);
  }
  function toggle() {
    if (!canDispatch()) return;
    const restartAt =
      !playing && elapsed >= clock.duration ? clock.frameAt(0) : undefined;
    setPlaying(!playing, restartAt);
  }
  return {
    duration: clock.duration,
    elapsed: clock.frameAt(elapsed).elapsed,
    playing,
    pause,
    seek,
    toggle,
  };
}
