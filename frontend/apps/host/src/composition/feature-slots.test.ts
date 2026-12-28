import type { FeatureSlots } from "@camera-path/slots";
import { expect, it } from "vitest";
import { featureSlots } from "./feature-slots";
it("keeps scene, timeline, settings and header contributions in host order", () => {
  const features: readonly FeatureSlots[] = featureSlots;
  expect(
    features.flatMap((f) => f.project?.scene ?? []).map((c) => c.name),
  ).toEqual([
    "CameraViewScene",
    "SceneGrid",
    "SceneSkybox",
    // SceneModels owns the hierarchy and mounts lights with the same transforms.
    "SceneModels",
    "AnchorsScene",
    "DistanceMeasurementsScene",
    "AreaMeasurementsScene",
    "SceneTextLabelsScene",
    "TrajectoryScene",
    "DepthOfFieldScene",
    "LidarScene",
  ]);
  expect(
    features.flatMap((f) => f.project?.sceneOverlay ?? []).map((c) => c.name),
  ).toEqual(["MobilePointOverlay", "DesktopCommentOverlay"]);
  expect(
    features.flatMap((f) => f.timeline?.tracks ?? []).map((c) => c.name),
  ).toEqual([
    "SpeedTimeline",
    "CameraAimTimeline",
    "CameraOrientationTimeline",
    "DepthOfFieldTimeline",
    "LidarTimeline",
  ]);
  expect(
    features.flatMap((f) => f.project?.commands ?? []).map((c) => c.name),
  ).toEqual([
    "AddCloudCommand",
    "AddGlbCommand",
    "RemoveCloudCommand",
    "RemoveTrajectoryCommand",
    "RemoveSpeedCommand",
    "RemoveAimCommand",
    "RemoveOrientationCommand",
    "AddDepthOfFieldCommand",
    "RemoveDepthOfFieldCommand",
    "AddLidarCommand",
    "RemoveLidarCommand",
  ]);
  expect(
    features.flatMap((f) => f.settings?.appearance ?? []).map((c) => c.name),
  ).toEqual(["AccentColorSettings"]);
  expect(
    features.flatMap((f) => f.settings?.graphics ?? []).map((c) => c.name),
  ).toEqual(["RendererSettings"]);
  expect(
    features.flatMap((f) => f.settings?.editor ?? []).map((c) => c.name),
  ).toEqual(["DesktopCommentReframeSettings", "GridSettings"]);
  expect(
    features.flatMap((f) => f.profile?.account ?? []).map((c) => c.name),
  ).toEqual(["ProfileControl"]);
  expect(
    features.flatMap((f) => f.navigation?.controls ?? []).map((c) => c.name),
  ).toEqual(["ThemeToggle"]);
});
