"use client";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { SceneLightsContent } from "./scene-lights-content";

export function SceneLights() {
  const { renderObjects } = useSceneServices();
  return <SceneLightsContent objects={renderObjects ?? []} />;
}
