"use client";
import { useEffect, useEffectEvent, useState } from "react";

import type { GaussianCloudLoadProgress } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-load-progress";
import type { GaussianCloudInstance } from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import type { GaussianCloudSource } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import {
  useGaussianCloudResourceCache,
  useSceneModelSources,
} from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import { useOptionalSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";

interface LoadedGaussianCloud {
  instance: GaussianCloudInstance;
  resourceKey: string | undefined;
  fileKey?: string;
  name: string | undefined;
  source: GaussianCloudSource;
  authorization?: AbortSignal;
  scope?: AbortSignal;
}

interface UseGaussianCloudOptions {
  name?: string;
  onProgress?: (progress: GaussianCloudLoadProgress) => void;
  initialWorldMatrix?: readonly number[];
  resourceKey?: string;
  fileKey?: string;
  retry?: object;
  source: GaussianCloudSource;
}

type UseGaussianCloudResult = readonly [
  cloud: GaussianCloudInstance | null,
  loading: boolean,
  error: Error | null,
  progress: GaussianCloudLoadProgress | null,
];

export function useGaussianCloud({
  name,
  onProgress,
  initialWorldMatrix,
  resourceKey,
  fileKey,
  retry,
  source,
}: UseGaussianCloudOptions): UseGaussianCloudResult {
  const cache = useGaussianCloudResourceCache();
  const modelSources = useSceneModelSources();
  const services = useOptionalSceneServices();
  const readPublicAsset = services?.readPublicAsset;
  const authorization =
    source.kind === "url"
      ? services?.publicAssetAuthorization?.(source.url)
      : undefined;
  const acquirePublicFile = useEffectEvent((url: string, signal: AbortSignal) =>
    readPublicAsset?.(url, signal),
  );
  const [progressState, setProgressState] = useState<{
    source: GaussianCloudSource;
    resourceKey: string | undefined;
    name: string | undefined;
    value: GaussianCloudLoadProgress;
  } | null>(null);
  const [loaded, setLoaded] = useState<LoadedGaussianCloud | null>(null);
  const [failed, setFailed] = useState<{
    error: Error;
    name: string | undefined;
    source: GaussianCloudSource;
    retry?: object;
  } | null>(null);
  const cloud =
    loaded &&
    modelSources !== null &&
    loaded.scope === modelSources?.signal &&
    loaded.fileKey === fileKey &&
    !loaded.scope?.aborted &&
    loaded.authorization === authorization &&
    !authorization?.aborted &&
    (resourceKey === undefined
      ? loaded.resourceKey === undefined &&
        loaded.source === source &&
        loaded.name === name
      : loaded.resourceKey === resourceKey)
      ? loaded.instance
      : null;
  const error =
    failed?.source === source && failed.name === name && failed.retry === retry
      ? failed.error
      : null;
  const notifyProgress = useEffectEvent((value: GaussianCloudLoadProgress) => {
    onProgress?.(value);
  });
  // A pose is a hint for a new resource, never part of its loading identity.
  const getInitialWorldMatrix = useEffectEvent(() => initialWorldMatrix);

  useEffect(() => {
    if (modelSources === null || modelSources?.signal.aborted) return;
    let active = true;
    const isCurrent = () =>
      active && !modelSources?.signal.aborted && !authorization?.aborted;
    let release: (() => void) | undefined;
    const options = { name, worldMatrix: getInitialWorldMatrix() };
    function observe(allowNewLease: boolean) {
      const lease = cache.acquire(
        source,
        options,
        resourceKey,
        (url, signal) => acquirePublicFile(url, signal),
        authorization,
        modelSources ?? undefined,
        fileKey,
      );
      const unsubscribe = lease.subscribeProgress((value) => {
        if (!isCurrent()) return;
        setProgressState({ source, resourceKey, name, value });
        // Relay directly rather than scheduling an effect for every chunk.
        notifyProgress(value);
      });
      release = () => {
        unsubscribe();
        lease.release();
      };
      void lease.promise.then(
        (result) => {
          if (!isCurrent()) return;
          setFailed(null);
          setLoaded({
            instance: result,
            name,
            source,
            resourceKey,
            fileKey,
            authorization,
            scope: modelSources?.signal,
          });
        },
        (reason: unknown) => {
          if (!isCurrent()) return;
          // The shared byte owner already handles its transport's lease retry.
          // Keep the existing fallback for resources loaded outside that owner.
          if (
            allowNewLease &&
            !lease.sharedSource &&
            lease.source.kind === "url" &&
            source.kind === "url" &&
            lease.source.url !== source.url
          ) {
            release?.();
            observe(false);
            return;
          }
          const error =
            reason instanceof Error ? reason : new Error(String(reason));
          setFailed({ error, name, source, retry });
        },
      );
    }
    observe(true);

    return () => {
      active = false;
      release?.();
    };
    // Keyed placements can renew the lease without tearing down the instance:
    // the cache releases on a microtask, and an acquired failure is evicted.
  }, [
    cache,
    name,
    resourceKey,
    fileKey,
    source,
    retry,
    authorization,
    modelSources,
  ]);

  const progress =
    progressState &&
    (resourceKey === undefined
      ? progressState.resourceKey === undefined &&
        progressState.source === source &&
        progressState.name === name
      : progressState.resourceKey === resourceKey)
      ? progressState.value
      : null;
  return [cloud, cloud === null && error === null, error, progress];
}
