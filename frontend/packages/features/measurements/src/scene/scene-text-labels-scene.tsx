"use client";

import { TimelineVisibilityGroup } from "@camera-path/scene-runtime/viewport/timeline-visibility-group";
import { timelineTargetKey } from "@camera-path/types/timeline-target-key";

import { useSceneTextLabels } from "@camera-path/api/resources";
import { SceneTextLabel } from "./scene-text-label";

export function SceneTextLabelsScene() {
  const { data } = useSceneTextLabels();
  if (data?.status !== 200) return null;
  return data.data.map((label) => (
    <TimelineVisibilityGroup
      key={label.id}
      id={timelineTargetKey("text_label", label.id)}
    >
      {(badgeRef) => <SceneTextLabel label={label} badgeRef={badgeRef} />}
    </TimelineVisibilityGroup>
  ));
}
