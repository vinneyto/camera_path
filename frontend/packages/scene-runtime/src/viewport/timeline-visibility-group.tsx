"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import type { Group } from "three";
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
  const group = useRef<Group>(null);
  const badge = useRef<HTMLElement | null>(null);
  const lastVisible = useRef(authoredVisible);
  function setBadge(element: HTMLElement | null) {
    badge.current = element;
    if (element) element.hidden = !lastVisible.current;
  }
  useLayoutEffect(() => {
    const object = group.current;
    if (!object) return;
    viewportTimelineVisibilityDependents.set(object, {
      id,
      authoredVisible,
      badge(visible) {
        lastVisible.current = visible;
        if (badge.current) badge.current.hidden = !visible;
      },
    });
    return () => {
      viewportTimelineVisibilityDependents.delete(object);
    };
  }, [id, authoredVisible]);
  return (
    <group ref={group} visible={authoredVisible}>
      <TimelineBadgeContext.Provider value={setBadge}>
        {children}
      </TimelineBadgeContext.Provider>
    </group>
  );
}
