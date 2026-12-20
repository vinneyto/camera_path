"use client";
import { useDisplayedSceneModels } from "@camera-path/api/resources/use-displayed-scene-models";
import { SceneLightsContent } from "./scene-lights-content";

export function SceneLights() {
  const { objects } = useDisplayedSceneModels();
  return <SceneLightsContent objects={objects} />;
}
