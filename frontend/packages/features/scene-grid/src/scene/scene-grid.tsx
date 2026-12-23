"use client";
import type { ThreeEvent } from "@react-three/fiber";
import { DoubleSide, Layers, Mesh } from "three";

import type {
  SceneSurfaceHit,
  SceneSurfaceProps,
} from "@camera-path/scene-runtime/surface";
import {
  useOpaqueDepthLines,
  RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER,
  RENDER_PIPELINE_SCENE_LAYER,
  RENDER_PIPELINE_DECORATION_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import type { Vec3 } from "@camera-path/types/project";
import {
  SCENE_GRID_DIVISIONS,
  SCENE_GRID_PLANE_ROTATION,
  SCENE_GRID_SIZE,
} from "../constants";
import { selectSceneGridAppearance } from "../selectors/select-scene-grid-appearance";

type PlacementEvents = Pick<
  SceneSurfaceProps,
  | "onSurfacePointerDown"
  | "onSurfacePointerMove"
  | "onSurfacePointerUp"
  | "onPointerOut"
  | "onPointerCancel"
>;

interface SceneGridProps {
  dark: boolean;
  interactive: boolean;
  placementEvents: PlacementEvents;
}

export function SceneGrid({
  dark,
  interactive,
  placementEvents,
}: SceneGridProps) {
  const pipeline = useOptionalRenderPipeline();
  const placementLayer = pipeline
    ? RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER
    : RENDER_PIPELINE_SCENE_LAYER;
  const planeLayers = new Layers();
  planeLayers.set(RENDER_PIPELINE_DECORATION_LAYER);
  if (interactive) planeLayers.enable(placementLayer);
  const lineLayers = new Layers();
  lineLayers.set(RENDER_PIPELINE_DECORATION_LAYER);
  const appearance = selectSceneGridAppearance({
    dark,
    webgpu: pipeline !== null,
  });

  const lines = useOpaqueDepthLines(
    appearance.lineColor,
    appearance.lineOpacity,
  );

  function isPlacementFallback(event: ThreeEvent<PointerEvent>) {
    // Let a registered model surface emit its own point and instance ID, even
    // when the grid is closer. Preview occluders must also suppress fallback
    // without becoming targets. Don't reorder or repeat the raycast.
    return (
      event.intersections[0]?.object === event.object &&
      !event.intersections.some(
        ({ eventObject }) =>
          eventObject !== event.eventObject &&
          (eventObject.userData.sceneSurfacePickable === true ||
            eventObject.userData.commentPlacementOccluder === true),
      )
    );
  }

  function hit(event: ThreeEvent<PointerEvent>): SceneSurfaceHit {
    return { position: event.point.toArray() as Vec3, normal: [0, 1, 0] };
  }

  // WebGL: grid (-3/-2), Spark (-1), then transparent helpers (0 and up).
  // WebGPU keeps its separate pre-splat pass and the existing grid ordering.
  return (
    <group>
      <mesh
        layers={planeLayers}
        onPointerCancel={placementEvents.onPointerCancel}
        onPointerDown={(event) => {
          if (isPlacementFallback(event))
            placementEvents.onSurfacePointerDown?.(hit(event), event);
        }}
        onPointerMove={(event) => {
          if (isPlacementFallback(event))
            placementEvents.onSurfacePointerMove?.(hit(event), event);
        }}
        onPointerOut={placementEvents.onPointerOut}
        onPointerUp={(event) => {
          if (isPlacementFallback(event))
            placementEvents.onSurfacePointerUp?.(hit(event), event);
        }}
        raycast={interactive ? Mesh.prototype.raycast : () => undefined}
        userData={{ sceneSurfacePickable: interactive }}
        renderOrder={appearance.renderOrder.plane}
        rotation={SCENE_GRID_PLANE_ROTATION}
      >
        <planeGeometry args={[SCENE_GRID_SIZE, SCENE_GRID_SIZE]} />
        <meshBasicMaterial
          color={appearance.planeColor}
          depthWrite={Boolean(pipeline)}
          opacity={appearance.planeOpacity}
          side={DoubleSide}
          transparent
        />
      </mesh>
      <gridHelper
        ref={lines}
        args={[SCENE_GRID_SIZE, SCENE_GRID_DIVISIONS]}
        layers={lineLayers}
        raycast={() => undefined}
        renderOrder={appearance.renderOrder.lines}
      >
        <lineBasicMaterial
          transparent
          depthTest
          depthWrite={false}
          color={appearance.lineColor}
          opacity={appearance.lineOpacity}
        />
      </gridHelper>
    </group>
  );
}
