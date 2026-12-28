"use client";
import { CLICKABLE, HOVERABLE, SELECTABLE } from "@camera-path/render-pipeline";
import { useSceneInteraction } from "@camera-path/store";
import type { ThreeElements } from "@react-three/fiber";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { Group, Matrix4 } from "three";
import {
  viewportTimelineContactBases,
  viewportTimelinePlacements,
} from "../viewport/viewport-timeline-placements";

type SceneObjectProps = Omit<ThreeElements["group"], "children" | "ref"> & {
  sceneObjectID: string;
  selectionId?: string;
  hoverable?: boolean;
  selectable?: boolean;
  clickable?: boolean;
  timelinePlacement?: boolean;
  timelineContactBasis?: Matrix4;
  children: (state: { hovered: boolean; selected: boolean }) => ReactNode;
};

export function SceneObject({
  sceneObjectID,
  selectionId = sceneObjectID,
  hoverable = true,
  selectable = true,
  clickable = false,
  timelinePlacement,
  timelineContactBasis,
  children,
  ...props
}: SceneObjectProps) {
  const group = useRef<Group>(null);
  const { hoveredObjectId, selectedObjectId } = useSceneInteraction();
  useLayoutEffect(() => {
    const object = group.current;
    if (!object || !timelinePlacement || !timelineContactBasis) return;
    viewportTimelineContactBases.set(object, timelineContactBasis);
    return () => {
      viewportTimelineContactBases.delete(object);
    };
  }, [timelinePlacement, timelineContactBasis]);
  useLayoutEffect(() => {
    const object = group.current;
    if (!object || !timelinePlacement) return;
    viewportTimelinePlacements.set(object, sceneObjectID);
    return () => {
      viewportTimelinePlacements.delete(object);
    };
  }, [sceneObjectID, timelinePlacement]);
  useLayoutEffect(() => {
    const object = group.current;
    if (!object) return;
    const flags = [
      [HOVERABLE, hoverable],
      [SELECTABLE, selectable],
      [CLICKABLE, clickable],
    ] as const;
    const previous = flags.map(([layer]) => object.layers.isEnabled(layer));
    for (const [layer, enabled] of flags) {
      if (enabled) object.layers.enable(layer);
      else object.layers.disable(layer);
    }
    return () => {
      flags.forEach(([layer], index) => {
        if (previous[index]) object.layers.enable(layer);
        else object.layers.disable(layer);
      });
    };
  }, [hoverable, selectable, clickable, props.layers]);
  return (
    <group
      {...props}
      ref={group}
      userData={{
        ...props.userData,
        sceneObjectID,
        ...(selectionId !== sceneObjectID && { sceneSelectionId: selectionId }),
      }}
    >
      {children({
        hovered:
          hoverable &&
          selectionId === sceneObjectID &&
          hoveredObjectId === sceneObjectID,
        selected:
          selectable &&
          selectionId === sceneObjectID &&
          selectedObjectId === sceneObjectID,
      })}
    </group>
  );
}
