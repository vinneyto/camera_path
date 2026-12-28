"use client";
import { useUserSettings } from "@camera-path/store";
import {
  MeshSelectionOutline,
  registerMeshOutlineDepth,
  useGroupFocusLayer,
} from "@camera-path/render-pipeline";
import { downloadSceneFile } from "@camera-path/scene-runtime/surface/model/download-scene-file";
import { useSceneModelSources } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import { setMeshPlacementTargets } from "@camera-path/scene-runtime/picking/set-mesh-placement-targets";
import type { SceneSurfaceProps } from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import { useOptionalSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import type { ThreeElements, ThreeEvent } from "@react-three/fiber";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Box3, LoadingManager, Mesh, Sphere, type Group } from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { disposeGlb } from "./dispose-glb";
import { meshSurfaceHit } from "./mesh-surface-hit";

type GlbSurfaceProps = Pick<
  ThreeElements["group"],
  "onPointerOut" | "onPointerCancel"
> &
  Pick<
    SceneSurfaceProps,
    | "onReady"
    | "onLoading"
    | "onProgress"
    | "onError"
    | "raycastable"
    | "commentOnly"
    | "sceneObjectId"
    | "onSurfacePointerDown"
    | "onSurfacePointerMove"
    | "onSurfacePointerUp"
  > & {
    fileKey?: string;
    url: string | null | undefined;
    selected: boolean;
    focusOutside?: boolean;
    retry?: object;
  };

export function GlbSurface({
  fileKey,
  sceneObjectId,
  url,
  retry,
  selected,
  focusOutside,
  onReady,
  onLoading,
  onProgress,
  onError,
  raycastable,
  commentOnly,
  onSurfacePointerDown,
  onSurfacePointerMove,
  onSurfacePointerUp,
  onPointerOut,
  onPointerCancel,
}: GlbSurfaceProps) {
  const { accentColor } = useUserSettings();
  const services = useOptionalSceneServices();
  const modelSources = useSceneModelSources();
  const readPublicAsset = services?.readPublicAsset;
  const authorization = url
    ? services?.publicAssetAuthorization?.(url)
    : undefined;
  const group = useRef<Group>(null);
  const [outlineTarget, setOutlineTarget] = useState<{
    fileKey?: string;
    root: Group;
  } | null>(null);
  const reportReady = useEffectEvent(
    (value: Parameters<NonNullable<typeof onReady>>[0]) => onReady?.(value),
  );
  const reportLoading = useEffectEvent(() => onLoading?.());
  const reportProgress = useEffectEvent(
    (progress: Parameters<NonNullable<typeof onProgress>>[0]) =>
      onProgress?.(progress),
  );
  const reportError = useEffectEvent((error: Error) => onError?.(error));
  const downloadUrl = useEffectEvent(() => url);
  const currentLease = useEffectEvent(
    (key: string, owner: typeof modelSources) =>
      key === fileKey && owner === modelSources && !authorization
        ? url
        : undefined,
  );
  const acquirePublicFile = useEffectEvent(
    (source: string, signal: AbortSignal) => readPublicAsset?.(source, signal),
  );
  const hasUrl = Boolean(url);
  useGroupFocusLayer(outlineTarget?.root, focusOutside);

  useEffect(() => {
    if (modelSources === null || modelSources?.signal.aborted) return;
    const parent = group.current;
    const source = downloadUrl();
    if (!source) {
      reportError(new Error("Missing GLB download URL"));
      return;
    }
    if (!parent || !hasUrl) return;
    const controller = new AbortController();
    const lifetime = modelSources
      ? AbortSignal.any([controller.signal, modelSources.signal])
      : controller.signal;
    const publicFile = acquirePublicFile(source, lifetime);
    const signal = publicFile?.signal ?? lifetime;
    const transfer = new AbortController();
    const transferSignal = AbortSignal.any([signal, transfer.signal]);
    let markSourceReady: (() => void) | undefined;
    let resource: GLTF | undefined;
    let unregisterOutlineDepth: (() => void) | undefined;
    reportLoading();

    function releaseResource() {
      if (!resource) return;
      const { scene } = resource;
      unregisterOutlineDepth?.();
      scene.removeFromParent();
      disposeGlb(resource);
      resource = undefined;
      setOutlineTarget((current) => (current?.root === scene ? null : current));
    }

    function download(source: string) {
      return downloadSceneFile(
        source,
        signal,
        reportProgress,
        (response) => `Could not download the model (${response.status})`,
      );
    }

    async function downloadWithRenewal(initialUrl: string) {
      if (fileKey && modelSources) {
        const lease = modelSources.acquire(
          fileKey,
          initialUrl,
          transferSignal,
          reportProgress,
          () => currentLease(fileKey, modelSources),
        );
        markSourceReady = lease.ready;
        return lease.promise;
      }
      try {
        return await download(initialUrl);
      } catch (error) {
        const latestUrl = downloadUrl();
        if (signal.aborted || !latestUrl || latestUrl === initialUrl)
          throw error;
        return download(latestUrl);
      }
    }

    async function load(target: Group, initialUrl: string) {
      const bytes = publicFile
        ? await (await publicFile.promise).arrayBuffer()
        : await downloadWithRenewal(initialUrl);
      if (signal.aborted) return;
      const manager = new LoadingManager();
      let textureFailed = false;
      manager.onError = () => {
        textureFailed = true;
      };
      manager.setURLModifier((resourceUrl) => {
        if (resourceUrl.startsWith("blob:") || resourceUrl.startsWith("data:"))
          return resourceUrl;
        throw new Error("GLB files must embed all buffers and textures");
      });
      const loaded = await new GLTFLoader(manager).parseAsync(bytes, "");
      if (signal.aborted) {
        disposeGlb(loaded);
        return;
      }
      resource = loaded;
      if (textureFailed)
        throw new Error("Could not load the embedded GLB textures");
      const box = new Box3().setFromObject(resource.scene);
      const sphere = box.getBoundingSphere(new Sphere());
      if (box.isEmpty() || !Number.isFinite(sphere.radius)) {
        throw new Error("The GLB has no visible geometry bounds");
      }
      resource.scene.traverse((object) => {
        if (!(object instanceof Mesh)) return;
        const materials = Array.isArray(object.material)
          ? object.material
          : [object.material];
        // Blended materials would cast opaque silhouettes in the shadow map.
        object.castShadow = materials.every(
          (material) => !material.transparent,
        );
        object.receiveShadow = true;
      });
      target.add(resource.scene);
      unregisterOutlineDepth = registerMeshOutlineDepth(resource.scene);
      setOutlineTarget({ fileKey, root: resource.scene });
      markSourceReady?.();
      publicFile?.ready();
      reportReady({
        bounds: {
          center: sphere.center.toArray(),
          radius: sphere.radius,
          min: box.min.toArray(),
          max: box.max.toArray(),
        },
      });
    }

    signal.addEventListener("abort", releaseResource, { once: true });
    void load(parent, source)
      .catch((error: unknown) => {
        releaseResource();
        if (!signal.aborted) {
          reportError(
            error instanceof Error
              ? error
              : new Error("Could not load the GLB model"),
          );
        }
      })
      .finally(() => transfer.abort());

    return () => {
      controller.abort();
      signal.removeEventListener("abort", releaseResource);
      releaseResource();
    };
    // A renewed signed URL points to the same immutable file.
  }, [fileKey, hasUrl, retry, authorization, modelSources]);

  useLayoutEffect(() => {
    // The shared placement raycaster visits registered surfaces, not arbitrary
    // children of event groups. Register the actual GLB meshes as well.
    if (outlineTarget)
      setMeshPlacementTargets(outlineTarget.root, raycastable === true);
  }, [outlineTarget, raycastable]);

  function surfaceHandler(handler: GlbSurfaceProps["onSurfacePointerDown"]) {
    if ((!raycastable && !commentOnly) || !handler) return undefined;
    return (event: ThreeEvent<PointerEvent>) => {
      event.stopPropagation();
      handler(meshSurfaceHit(event, sceneObjectId), event);
    };
  }

  return (
    <group
      ref={group}
      userData={{
        sceneSurfacePickable: raycastable,
        commentPlacementOccluder: commentOnly,
      }}
      onPointerDown={surfaceHandler(onSurfacePointerDown)}
      onPointerMove={surfaceHandler(onSurfacePointerMove)}
      onPointerUp={surfaceHandler(onSurfacePointerUp)}
      onPointerOut={raycastable || commentOnly ? onPointerOut : undefined}
      onPointerCancel={raycastable || commentOnly ? onPointerCancel : undefined}
    >
      {selected &&
        hasUrl &&
        outlineTarget &&
        outlineTarget.fileKey === fileKey && (
          <MeshSelectionOutline
            color={accentColor}
            target={outlineTarget.root}
          />
        )}
    </group>
  );
}
