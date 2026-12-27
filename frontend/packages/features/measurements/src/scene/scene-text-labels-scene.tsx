"use client";

import { useSceneTextLabels } from "@camera-path/api/resources";
import { SceneTextLabel } from "./scene-text-label";

export function SceneTextLabelsScene() {
  const { data } = useSceneTextLabels();
  if (data?.status !== 200) return null;
  return data.data.map((label) => (
    <SceneTextLabel key={label.id} label={label} />
  ));
}
