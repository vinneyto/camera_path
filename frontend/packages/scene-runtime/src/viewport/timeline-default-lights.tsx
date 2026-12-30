"use client";

import { useLayoutEffect, useRef } from "react";
import type { Group } from "three";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

export function TimelineDefaultLights({
  authoredVisible,
  lightIds,
  ambient,
  directional,
  direction,
}: {
  authoredVisible: boolean;
  lightIds: readonly string[];
  ambient: number;
  directional: number;
  direction: [number, number, number];
}) {
  const root = useRef<Group>(null);
  useLayoutEffect(() => {
    const object = root.current;
    if (!object) return;
    viewportTimelineVisibilityDependents.set(object, {
      authoredVisible,
      lightIds,
    });
    return () => {
      viewportTimelineVisibilityDependents.delete(object);
    };
  }, [authoredVisible, lightIds]);
  return (
    <group ref={root} visible={authoredVisible}>
      <ambientLight intensity={ambient} />
      <directionalLight intensity={directional} position={direction} />
    </group>
  );
}
