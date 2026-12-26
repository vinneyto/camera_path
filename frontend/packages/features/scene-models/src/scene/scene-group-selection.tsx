"use client";

import { MeshSelectionOutline } from "@camera-path/render-pipeline";
import { SceneObjectInteractor } from "@camera-path/scene-runtime/interaction/scene-object-interactor";
import { useUserSettings } from "@camera-path/store";
import { useThree } from "@react-three/fiber";
import { useCallback, type ComponentProps } from "react";
import type { Object3D } from "three";

export function SceneGroupSelection(
  props: Omit<ComponentProps<typeof SceneObjectInteractor>, "children">,
) {
  const scene = useThree((state) => state.scene);
  const { accentColor } = useUserSettings();
  const groupId = props.model.id;
  // The outline pass uses this identity for its resource lifetime.
  const includes = useCallback(
    (mesh: Object3D) => {
      for (let cursor = mesh.parent; cursor; cursor = cursor.parent) {
        if (typeof cursor.userData.sceneObjectID === "string")
          return cursor.userData.sceneSelectionId === groupId;
      }
      return false;
    },
    [groupId],
  );
  return (
    <SceneObjectInteractor {...props}>
      {({ selected }) =>
        selected && (
          <MeshSelectionOutline
            target={scene}
            includes={includes}
            color={accentColor}
          />
        )
      }
    </SceneObjectInteractor>
  );
}
