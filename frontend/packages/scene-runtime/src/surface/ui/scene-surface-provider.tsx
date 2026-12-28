"use client";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useMemo,
} from "react";

import { GaussianCloudResourceCache } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-resource-cache";
import type { GaussianRenderingBackend } from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import type { SceneModelSourceCache } from "../model/scene-model-source-cache";

interface SceneSurfaceProviderProps extends PropsWithChildren {
  backend: GaussianRenderingBackend;
  /** null means the mounted project has no current model read authority. */
  modelSources?: SceneModelSourceCache | null;
}

interface BackendOwnership {
  count: number;
  disposeTimer: number | null;
}

const SceneSurfaceBackendContext =
  createContext<GaussianRenderingBackend | null>(null);
const GaussianCloudResourceCacheContext =
  createContext<GaussianCloudResourceCache | null>(null);
const SceneModelSourceContext = createContext<
  SceneModelSourceCache | null | undefined
>(undefined);
const backendOwnership = new WeakMap<
  GaussianRenderingBackend,
  BackendOwnership
>();

export function SceneSurfaceProvider({
  backend,
  modelSources,
  children,
}: SceneSurfaceProviderProps) {
  // The cache is a mutable resource owner shared by descendant effects. Its
  // identity must remain tied to the backend, not to individual React renders.
  const cloudResourceCache = useMemo(
    () => new GaussianCloudResourceCache(backend),
    [backend],
  );

  useEffect(() => {
    const ownership = backendOwnership.get(backend) ?? {
      count: 0,
      disposeTimer: null,
    };
    if (ownership.disposeTimer !== null)
      window.clearTimeout(ownership.disposeTimer);
    ownership.disposeTimer = null;
    ownership.count += 1;
    backendOwnership.set(backend, ownership);

    return () => {
      ownership.count -= 1;
      if (ownership.count !== 0) return;
      // Strict Mode immediately re-runs effects after its development probe.
      // Delaying disposal one tick lets that re-run retain the same backend.
      ownership.disposeTimer = window.setTimeout(() => {
        if (ownership.count !== 0) return;
        backendOwnership.delete(backend);
        backend.dispose();
      }, 0);
    };
  }, [backend]);

  const content =
    backend.container === null ? (
      children
    ) : (
      <primitive dispose={null} object={backend.container}>
        {children}
      </primitive>
    );

  return (
    <SceneSurfaceBackendContext.Provider value={backend}>
      <GaussianCloudResourceCacheContext.Provider value={cloudResourceCache}>
        <SceneModelSourceContext.Provider value={modelSources}>
          {content}
        </SceneModelSourceContext.Provider>
      </GaussianCloudResourceCacheContext.Provider>
    </SceneSurfaceBackendContext.Provider>
  );
}

export function useSceneModelSources() {
  return useContext(SceneModelSourceContext);
}

export function useSceneSurfaceBackend(): GaussianRenderingBackend {
  const backend = useContext(SceneSurfaceBackendContext);
  if (backend === null) {
    throw new Error(
      "SceneSurface must be rendered inside SceneSurfaceProvider",
    );
  }
  return backend;
}

export function useGaussianCloudResourceCache(): GaussianCloudResourceCache {
  const cache = useContext(GaussianCloudResourceCacheContext);
  if (cache === null) {
    throw new Error(
      "Gaussian cloud resources must be used inside SceneSurfaceProvider",
    );
  }
  return cache;
}
