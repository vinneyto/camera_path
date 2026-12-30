"use client";
import { useEditorActions } from "@camera-path/actions";
import type { TimelineAvailability } from "@camera-path/actions/use-displayed-timeline";
import { usePlaybackState } from "@camera-path/store";
import type { PlaybackTrajectory } from "@camera-path/types/timeline-views";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useEffectEvent, useLayoutEffect } from "react";

export function TrajectoryPlaybackLoop({
  trajectory,
  availability,
}: {
  trajectory: PlaybackTrajectory | null;
  availability: TimelineAvailability;
}) {
  const clock = getProjectClock(trajectory);
  const { playing, elapsed } = usePlaybackState();
  const { advancePlayback, setPlaybackFrame, setPlaying } = useEditorActions();
  const syncClock = useEffectEvent(() =>
    setPlaybackFrame(clock.frameAt(elapsed), "sync"),
  );

  // A new route/track or revision can change the sample, not the current time.
  useLayoutEffect(() => {
    if (availability === "present") syncClock();
  }, [availability, clock]);
  useLayoutEffect(() => {
    if (!playing) return;
    if (availability === "absent") {
      setPlaying(false);
      return;
    }
    // A gap can suspend the clock, but cannot end the current play request.
    if (availability !== "present") return;
    let active = true;
    let animationFrame = 0;
    let previous = performance.now();
    function animate(now: number) {
      if (!active) return;
      const delta = Math.max(0, now - previous) / 1000;
      previous = now;
      if (advancePlayback(delta, clock.duration, clock.frameAt) && active) {
        animationFrame = requestAnimationFrame(animate);
      }
    }
    animationFrame = requestAnimationFrame(animate);
    return () => {
      active = false;
      cancelAnimationFrame(animationFrame);
    };
  }, [advancePlayback, availability, clock, playing, setPlaying]);

  return null;
}
