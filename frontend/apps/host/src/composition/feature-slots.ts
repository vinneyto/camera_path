import { slots as agentProviderSlots } from "@camera-path/feature-agent-provider";
import { slots as anchorsSlots } from "@camera-path/feature-anchors";
import { slots as appearanceSlots } from "@camera-path/feature-appearance";
import { slots as cameraAimSlots } from "@camera-path/feature-camera-aim";
import { slots as cameraOrientationSlots } from "@camera-path/feature-camera-orientation";
import { slots as cameraViewSlots } from "@camera-path/feature-camera-view";
import { slots as chatAgentSlots } from "@camera-path/feature-chat-agent";
import { slots as depthOfFieldSlots } from "@camera-path/feature-depth-of-field";
import { slots as identitySlots } from "@camera-path/feature-identity";
import { slots as librarySlots } from "@camera-path/feature-library";
import { slots as jobsSlots } from "@camera-path/feature-jobs";
import { slots as jobDetailsSlots } from "@camera-path/feature-job-details";
import { slots as lidarSlots } from "@camera-path/feature-lidar";
import { slots as measurementsSlots } from "@camera-path/feature-measurements";
import { slots as playbackSlots } from "@camera-path/feature-playback";
import { slots as projectsSlots } from "@camera-path/feature-projects";
import { slots as rendererPreferencesSlots } from "@camera-path/feature-renderer-preferences";
import { slots as sceneGridSlots } from "@camera-path/feature-scene-grid";
import { slots as sceneModelsSlots } from "@camera-path/feature-scene-models";
import { slots as speedTrackSlots } from "@camera-path/feature-speed-track";
import { slots as trajectorySlots } from "@camera-path/feature-trajectory";
import type { FeatureSlots } from "@camera-path/slots";

/** Catalog order, followed by local component order, defines each slot's order. */
export const featureSlots = [
  rendererPreferencesSlots,
  appearanceSlots,
  identitySlots,
  agentProviderSlots,
  cameraViewSlots,
  sceneGridSlots,
  sceneModelsSlots,
  anchorsSlots,
  measurementsSlots,
  trajectorySlots,
  speedTrackSlots,
  cameraAimSlots,
  cameraOrientationSlots,
  depthOfFieldSlots,
  lidarSlots,
  playbackSlots,
  chatAgentSlots,
  projectsSlots,
  librarySlots,
  jobsSlots,
  jobDetailsSlots,
] as const satisfies readonly FeatureSlots[];
