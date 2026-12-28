"use client";
import { useSceneInteraction } from "@camera-path/store";
import type {
  SceneObjectTransform,
  SceneObjectTransformInteraction,
} from "@camera-path/types/scene-object-transform";
import type { ComponentProps } from "react";
import type { Matrix4, Quaternion } from "three";
import { SceneObject } from "./scene-object";
import { Widgets } from "./widgets";

type SceneObjectInteractorProps = Omit<
  ComponentProps<typeof SceneObject>,
  "sceneObjectID" | "matrix" | "matrixAutoUpdate"
> & {
  model: SceneObjectTransform & { id: string };
  worldMatrix: Matrix4;
  presentationMatrix?: Matrix4;
  parentMatrix: Matrix4;
  parentRotation: Quaternion;
  editable?: boolean;
  interaction?: SceneObjectTransformInteraction;
};

export function SceneObjectInteractor({
  model,
  worldMatrix,
  presentationMatrix,
  parentMatrix,
  parentRotation,
  editable = false,
  interaction,
  children,
  ...props
}: SceneObjectInteractorProps) {
  const { widget, additionalObjectIds } = useSceneInteraction();
  return (
    <SceneObject
      {...props}
      sceneObjectID={model.id}
      timelineContactBasis={worldMatrix}
      // Rendering and existing raycasts traverse this same Three object.
      matrix={presentationMatrix ?? worldMatrix}
      matrixAutoUpdate={false}
    >
      {(state) => (
        <>
          {children(state)}
          {editable &&
            state.selected &&
            additionalObjectIds.length === 0 &&
            interaction && (
              <Widgets
                sceneObjectID={model.id}
                mode={widget}
                transform={model}
                parentMatrix={parentMatrix}
                parentRotation={parentRotation}
                enabled={!interaction.pending}
                onStart={() => interaction.begin(model.id, model)}
                onChange={(value) => interaction.change(model.id, value)}
                onCommit={(value) => interaction.commit(model.id, value)}
                onCancel={() => interaction.cancel(model.id)}
              />
            )}
        </>
      )}
    </SceneObject>
  );
}
