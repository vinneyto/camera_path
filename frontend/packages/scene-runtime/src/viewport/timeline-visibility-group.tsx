"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { Group } from "three";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

export function TimelineVisibilityGroup({
  id,
  authoredVisible = true,
  children,
}: {
  id: string;
  authoredVisible?: boolean;
  children:
    | ReactNode
    | ((badgeRef: (element: HTMLElement | null) => void) => ReactNode);
}) {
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
    viewportTimelineVisibilityDependents.set(object, {
      id,
      authoredVisible,
      badge(visible, opacity) {
        lastVisible.current = visible;
        lastOpacity.current = opacity;
        if (badge.current) {
          badge.current.hidden = !visible;
          badge.current.style.opacity = opacity === 1 ? "" : String(opacity);
        }
      },
    });
    return () => {
      viewportTimelineVisibilityDependents.delete(object);
    };
  }, [id, authoredVisible]);
  return (
    <group ref={group} visible={authoredVisible}>
      {typeof children === "function" ? children(setBadge) : children}
    </group>
  );
}
