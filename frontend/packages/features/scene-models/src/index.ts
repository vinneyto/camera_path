import type { FeatureSlots } from "@camera-path/slots";
import { ViewerScene } from "./scene/viewer-scene";
import { SceneModels } from "./scene/scene";
import { SceneLights } from "./scene/scene-lights";
import { SceneSkybox } from "./scene/scene-skybox";
import { CloudPlacementHint } from "./ui/hint";
import { AddCloudCommand } from "./commands/add-cloud-command";
import { AddGlbCommand } from "./commands/add-glb-command";
import { RemoveCloudCommand } from "./commands/remove-cloud-command";
import { TransformToolbar } from "./ui/transform-toolbar";
import { SceneObjectsPanel } from "./ui/scene-objects-panel";
import { SceneObjectLifecycleEffect } from "./model/scene-object-lifecycle-effect";

export const slots = {
  project: {
    root: [SceneObjectLifecycleEffect],
    scene: [SceneSkybox, SceneModels, SceneLights],
    viewerScene: [ViewerScene],
    hints: [CloudPlacementHint],
    toolbar: [SceneObjectsPanel, TransformToolbar],
    commands: [AddCloudCommand, AddGlbCommand, RemoveCloudCommand],
  },
} as const satisfies FeatureSlots;
