"use client";
import { useSceneModels } from "@camera-path/api/resources";
import { SceneLightsContent } from "./scene-lights-content";

export function SceneLights() {
  const scene = useSceneModels();
  return <SceneLightsContent objects={scene.data?.data ?? []} />;
}
