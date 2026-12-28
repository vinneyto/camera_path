"use client";
import { useFrame, useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef } from "react";
import { MathUtils, Raycaster, Vector2, Vector3 } from "three";
import { dof } from "three/addons/tsl/display/DepthOfFieldNode.js";
import { perspectiveDepthToViewZ, rtt, uniform } from "three/tsl";
import { PerspectiveCamera, type Node } from "three/webgpu";

import type { ResolvedDepthOfFieldFocus } from "@camera-path/trajectory-math";

import { forEachCenterWeightedAutofocusRay } from "@camera-path/scene-runtime/three/for-each-center-weighted-autofocus-ray";
import {
  useRenderPipeline,
  DEPTH_OF_FIELD_AUTOFOCUS_LAYER,
} from "@camera-path/render-pipeline";
import { weightedMedianFocusDistance } from "@camera-path/scene-runtime/three/weighted-median-focus-distance";

interface DepthOfFieldProps {
  bokeh: number;
  deterministic?: boolean;
  focalLength: number;
  focus: ResolvedDepthOfFieldFocus;
}

interface DisposableDepthOfFieldNode extends Node<"vec4"> {
  dispose(): void;
  // In Three r185, DoF's dispose() omits this blur created during setup().
  _CoCBlurredMaterial: { colorNode: { dispose(): void } | null };
}

interface FloatUniformNode extends Node<"float"> {
  value: number;
}

interface DepthOfFieldResources {
  focusDistance: FloatUniformNode;
  focusTargetDistance: number;
  lastAutofocusTime: number;
  pointer: Vector2;
  principalPoint: Vector3;
  raycaster: Raycaster;
  direction: Vector3;
  focusPoint: Vector3;
}

export function DepthOfField({
  bokeh,
  deterministic = false,
  focalLength,
  focus,
}: DepthOfFieldProps) {
  const camera = useThree((state) => state.camera);
  const scene = useThree((state) => state.scene);
  const { registerEffect } = useRenderPipeline();
  const resourcesRef = useRef<DepthOfFieldResources | null>(null);

  useLayoutEffect(() => {
    if (!(camera instanceof PerspectiveCamera)) {
      throw new TypeError("Depth of field requires a PerspectiveCamera");
    }
    const focusDistance = uniform(1) as FloatUniformNode;
    const focalLengthNode = uniform(focalLength) as FloatUniformNode;
    const raycaster = new Raycaster();
    raycaster.layers.set(DEPTH_OF_FIELD_AUTOFOCUS_LAYER);
    const resources: DepthOfFieldResources = {
      focusDistance,
      focusTargetDistance: 1,
      lastAutofocusTime: -Infinity,
      pointer: new Vector2(),
      principalPoint: new Vector3(),
      raycaster,
      direction: new Vector3(),
      focusPoint: new Vector3(),
    };
    resourcesRef.current = resources;
    const unregister = registerEffect((input, sceneDepth, onDispose) => {
      const viewDepth = perspectiveDepthToViewZ(
        sceneDepth,
        uniform(camera.near),
        uniform(camera.far),
      );
      // Own the RTT that dof() would implicitly create for the composed input.
      const inputTexture = rtt(input);
      // Three r185's RTTNode inherits Node.dispose(), which frees neither.
      const { _quadMesh } = inputTexture as typeof inputTexture & {
        _quadMesh: { material: { dispose(): void } };
      };
      const output = dof(
        inputTexture,
        viewDepth,
        focusDistance,
        focalLengthNode,
        bokeh,
      ) as unknown as DisposableDepthOfFieldNode;
      onDispose(() => {
        output._CoCBlurredMaterial.colorNode?.dispose();
        output.dispose();
        _quadMesh.material.dispose();
        inputTexture.renderTarget?.dispose();
      });
      return output;
    });
    return () => {
      resourcesRef.current = null;
      unregister();
    };
  }, [bokeh, camera, focalLength, registerEffect]);

  useFrame((_state, delta) => {
    const resources = resourcesRef.current;
    if (resources === null || !(camera instanceof PerspectiveCamera)) return;
    const now = performance.now();
    if (focus.kind === "scene_point") {
      const distance = resources.focusPoint
        .fromArray(focus.position)
        .sub(camera.position)
        .dot(camera.getWorldDirection(resources.direction));
      if (distance > camera.near) resources.focusTargetDistance = distance;
      else if (deterministic) resources.focusTargetDistance = 1;
    } else if (deterministic || now - resources.lastAutofocusTime >= 50) {
      resources.lastAutofocusTime = now;
      scene.updateMatrixWorld(true);
      const samples: Array<{ distance: number; weight: number }> = [];
      forEachCenterWeightedAutofocusRay(
        camera,
        resources.raycaster,
        resources,
        (raycaster, sample) => {
          const hit = raycaster.intersectObjects(scene.children, true)[0];
          if (hit !== undefined) {
            samples.push({ distance: hit.distance, weight: sample.weight });
          }
        },
      );
      const distance = weightedMedianFocusDistance(samples);
      if (deterministic) resources.focusTargetDistance = distance ?? 1;
      else if (distance !== null) {
        const deadZone = Math.max(distance * 0.01, 0.0001);
        if (Math.abs(distance - resources.focusTargetDistance) > deadZone) {
          resources.focusTargetDistance = distance;
        }
      }
    }
    resources.focusDistance.value = deterministic
      ? resources.focusTargetDistance
      : MathUtils.damp(
          resources.focusDistance.value,
          resources.focusTargetDistance,
          12,
          delta,
        );
  });

  return null;
}
