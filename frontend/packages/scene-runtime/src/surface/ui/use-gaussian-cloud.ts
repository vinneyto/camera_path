"use client";
import { useEffect, useEffectEvent, useState } from "react";

import type { GaussianCloudLoadProgress } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-load-progress";
import type { GaussianCloudInstance } from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import type { GaussianCloudSource } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import { useGaussianCloudResourceCache } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import { useOptionalSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";

interface LoadedGaussianCloud {
  instance: GaussianCloudInstance;
  resourceKey: string | undefined;
  name: string | undefined;
  source: GaussianCloudSource;
  authorization?: AbortSignal;
}

interface UseGaussianCloudOptions {
  name?: string;
  onProgress?: (progress: GaussianCloudLoadProgress) => void;
  initialWorldMatrix?: readonly number[];
  resourceKey?: string;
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
  retry,
  source,
}: UseGaussianCloudOptions): UseGaussianCloudResult {
  const cache = useGaussianCloudResourceCache();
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
    let active = true;
    let release: (() => void) | undefined;
    const options = { name, worldMatrix: getInitialWorldMatrix() };
    function observe(allowNewLease: boolean) {
      const lease = cache.acquire(
        source,
        options,
        resourceKey,
        (url, signal) => acquirePublicFile(url, signal),
        authorization,
      );
      const unsubscribe = lease.subscribeProgress((value) => {
        if (!active) return;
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
          if (!active) return;
          setFailed(null);
          setLoaded({
            instance: result,
            name,
            source,
            resourceKey,
            authorization,
          });
        },
        (reason: unknown) => {
          if (!active) return;
          // A renewed URL can arrive while a keyed transfer is still running.
          // It stays shared if healthy; retry once if that earlier lease fails.
          if (
            allowNewLease &&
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
  }, [cache, name, resourceKey, source, retry, authorization]);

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
