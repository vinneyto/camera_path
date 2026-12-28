"use client";
import { useEditorActions } from "@camera-path/actions";
import { usePlaybackState } from "@camera-path/store";
import type { PlaybackTrajectory } from "@camera-path/types/timeline-views";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useEffect, useEffectEvent } from "react";

export function TrajectoryPlaybackLoop({
  trajectory,
}: {
  trajectory: PlaybackTrajectory | null;
}) {
  const clock = getProjectClock(trajectory);
  const { playing, elapsed } = usePlaybackState();
  const { advancePlayback, setPlaybackFrame } = useEditorActions();
  const syncClock = useEffectEvent(() =>
    setPlaybackFrame(clock.frameAt(elapsed)),
  );

  // A new route/track or revision can change the sample, not the current time.
  useEffect(() => {
    syncClock();
  }, [clock]);
  useEffect(() => {
    if (!playing) return;
    let animationFrame = 0;
    let previous = performance.now();
    function animate(now: number) {
      const delta = Math.max(0, now - previous) / 1000;
      previous = now;
      if (advancePlayback(delta, clock.duration, clock.frameAt)) {
        animationFrame = requestAnimationFrame(animate);
      }
    }
    animationFrame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(animationFrame);
  }, [advancePlayback, clock, playing]);

  return null;
}
