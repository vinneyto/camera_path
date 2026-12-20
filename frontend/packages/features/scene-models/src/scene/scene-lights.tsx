"use client";
import { useDisplayedSceneModels } from "@camera-path/api/resources/use-displayed-scene-models";
import { SceneLightsContent } from "./scene-lights-content";

export function SceneLights() {
  const { objects, previewing } = useDisplayedSceneModels();
  return previewing ? null : <SceneLightsContent objects={objects} />;
}
