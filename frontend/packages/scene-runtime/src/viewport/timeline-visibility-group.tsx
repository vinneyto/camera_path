"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import type { Group } from "three";
import { useThree } from "@react-three/fiber";
import { readTimelineBadgePresentation } from "./publish-timeline-badges";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

const TimelineBadgeContext = createContext<
  ((element: HTMLElement | null) => void) | undefined
>(undefined);

export function useTimelineBadge() {
  return useContext(TimelineBadgeContext);
}

export function TimelineVisibilityGroup({
  id,
  authoredVisible = true,
  children,
}: {
  id: string;
  authoredVisible?: boolean;
  children: ReactNode;
}) {
  const scene = useThree((state) => state.scene);
  const group = useRef<Group>(null);
  const badge = useRef<HTMLElement | null>(null);
  const lastVisible = useRef(authoredVisible);
  const lastOpacity = useRef(1);
  function setBadge(element: HTMLElement | null) {
    badge.current = element;
    if (element) {
      element.hidden = !lastVisible.current;
      element.style.opacity =
        lastOpacity.current === 1 ? "" : String(lastOpacity.current);
    }
  }
  useLayoutEffect(() => {
    const object = group.current;
    if (!object) return;
    const publishBadge = (visible: boolean, opacity: number) => {
      lastVisible.current = visible;
      lastOpacity.current = opacity;
      if (badge.current) {
        badge.current.hidden = !visible;
        badge.current.style.opacity = opacity === 1 ? "" : String(opacity);
      }
    };
    viewportTimelineVisibilityDependents.set(object, {
      id,
      authoredVisible,
      badge: publishBadge,
    });
    publishBadge(...readTimelineBadgePresentation(scene, id, authoredVisible));
    return () => {
      viewportTimelineVisibilityDependents.delete(object);
    };
  }, [scene, id, authoredVisible]);
  return (
    <group ref={group} visible={authoredVisible}>
      <TimelineBadgeContext.Provider value={setBadge}>
        {children}
      </TimelineBadgeContext.Provider>
    </group>
  );
}
