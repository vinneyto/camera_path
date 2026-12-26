"use client";
import { hasVisibleSceneLights } from "@camera-path/types/has-visible-scene-lights";
import { Slot } from "@camera-path/slots";
import {
  SceneSurfaceProvider,
  useGaussianRenderingBackend,
  type SceneSurfaceBackground,
  type SceneSurfaceReady,
} from "@camera-path/scene-runtime/surface";
import { SceneServicesProvider } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import type { SceneObject } from "@camera-path/types/api";
import { useState } from "react";
import { SCENE_DIRECTIONAL_LIGHT_POSITION } from "../scene-editor/constants";
import { selectSceneLighting } from "../scene-editor/selectors/select-scene-lighting";
import { ViewerRenderer } from "./viewer-renderer";
import type { ViewerSession } from "./viewer-session";

const DARK: SceneSurfaceBackground = [12 / 255, 16 / 255, 23 / 255, 1];
const LIGHT: SceneSurfaceBackground = [235 / 255, 233 / 255, 229 / 255, 1];

export function ViewerContents({
  objects,
  dark,
  session,
}: {
  objects: SceneObject[];
  dark: boolean;
  session: ViewerSession;
}) {
  const backend = useGaussianRenderingBackend(dark ? DARK : LIGHT);
  const lighting = selectSceneLighting(dark);
  const [bounds, setBounds] = useState<
    Record<string, SceneSurfaceReady["bounds"]>
  >({});
  const [viewer] = useState(() => ({
    objects,
    expectAssets: session.expectAssets,
    assetReady: (id: string, bound?: SceneSurfaceReady["bounds"]) => {
      if (bound) setBounds((previous) => ({ ...previous, [id]: bound }));
      session.assetReady(id, bound);
    },
    assetLoading: session.assetLoading,
    assetError: session.assetError,
  }));
  return (
    <SceneSurfaceProvider backend={backend}>
      <SceneServicesProvider
        value={{
          backend,
          viewer,
          dark,
          interactive: false,
          canEdit: false,
          bottomInset: 0,
          depthSupported: false,
          radius: null,
          surfaceBounds: bounds,
          orbitTarget: [0, 0, 0],
          setOrbitTarget: () => undefined,
          frame: () => undefined,
          reportBounds: () => undefined,
          requestDepth: () => undefined,
        }}
      >
        <Slot name="project.viewerScene" />
        {!hasVisibleSceneLights(objects) && (
          <>
            <ambientLight intensity={lighting.ambient} />
            <directionalLight
              intensity={lighting.directional}
              position={SCENE_DIRECTIONAL_LIGHT_POSITION}
            />
          </>
        )}
        <ViewerRenderer session={session} />
      </SceneServicesProvider>
    </SceneSurfaceProvider>
  );
}
