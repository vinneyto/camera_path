"use client";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  useCloudPlacement,
  useEditorActions,
  type SceneObjectReview,
} from "@camera-path/actions";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import type { SceneSurfaceHit } from "@camera-path/scene-runtime/surface";
import type { LibraryAsset, SceneObject } from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";
import { usePointerTap } from "@camera-path/ui-kit/lib/use-pointer-tap";

import { createLibraryObjectTransform } from "./create-library-object-transform";

let nextPlacementKey = 0;
const ORIGIN_HIT: SceneSurfaceHit = { position: [0, 0, 0], normal: [0, 1, 0] };
type PlacementPointerEvent = Pick<
  PointerEvent,
  "pointerId" | "clientX" | "clientY"
>;

export interface PlacementPreview {
  asset: LibraryAsset;
  hit: SceneSurfaceHit;
  resourceKey: string;
}

export function useCloudPlacementInteraction({
  onPlace,
  clouds,
}: {
  onPlace: (
    assetId: string,
    position: Vec3,
    review?: SceneObjectReview,
  ) => Promise<boolean | SceneObject>;
  clouds: SceneObject[];
}) {
  const { pendingCloud, cancel } = useCloudPlacement();
  const allowed = useSceneWriteGuard();
  const { canPointerPlaceCloud, captureSceneEditTool } = useEditorActions();
  const pointerAllowed = () =>
    allowed() && pendingCloud !== null && canPointerPlaceCloud(pendingCloud);
  const [preview, setPreview] = useState<PlacementPreview | null>(null);
  const placementIdentity = useRef<{
    asset: LibraryAsset;
    resourceKey: string;
  } | null>(null);
  const [placed, setPlaced] = useState<
    (PlacementPreview & { previousIds: Set<string>; savedId?: string }) | null
  >(null);
  const [transferred, setTransferred] = useState<Record<string, string>>({});
  const placedCloud =
    placed &&
    clouds.find((cloud) =>
      placed.savedId !== undefined
        ? cloud.id === placed.savedId
        : !placed.previousIds.has(cloud.id) &&
          cloud.library_asset_id === placed.asset.id &&
          cloud.position.every(
            (value, axis) =>
              Math.abs(
                value -
                  createLibraryObjectTransform(
                    placed.asset,
                    placed.hit.position,
                  ).position[axis],
              ) < 0.0002,
          ),
    );
  function resourceKeyForAsset(asset: LibraryAsset): string {
    if (placementIdentity.current?.asset !== asset)
      placementIdentity.current = {
        asset,
        resourceKey: `placement-${++nextPlacementKey}`,
      };
    return placementIdentity.current.resourceKey;
  }
  async function confirm(
    asset: LibraryAsset,
    hit: SceneSurfaceHit,
    reviewed?: Omit<SceneObjectReview, "expected">,
  ) {
    if (!allowed()) return false;
    reviewed?.assertCurrent();
    const committed = { asset, hit, resourceKey: resourceKeyForAsset(asset) };
    const expected = createLibraryObjectTransform(asset, hit.position);
    expected.position = expected.position.map((v) =>
      Number(v.toFixed(4)),
    ) as Vec3;
    const previousIds = new Set(clouds.map((cloud) => cloud.id));
    const ownsTool = reviewed ? captureSceneEditTool() : null;
    // Reviewed placement transfers the preview to the exact returned ID.
    if (!reviewed) setPlaced({ ...committed, previousIds });
    let created: boolean | SceneObject = false;
    try {
      created = await (reviewed
        ? onPlace(asset.id, expected.position, {
            ...reviewed,
            expected,
            assetFileId: asset.primary_file_id,
          })
        : onPlace(asset.id, expected.position));
      if (ownsTool?.() && typeof created === "object")
        setPlaced({ ...committed, previousIds, savedId: created.id });
      return created;
    } finally {
      if (!created)
        setPlaced((current) =>
          current?.resourceKey === committed.resourceKey ? null : current,
        );
    }
  }
  const {
    cancel: cancelTap,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
  } = usePointerTap({
    movementThreshold: 5,
    onTap: (hit: SceneSurfaceHit) => {
      if (
        !allowed() ||
        pendingCloud === null ||
        !canPointerPlaceCloud(pendingCloud)
      )
        return;
      void confirm(pendingCloud, hit).catch(() => {});
      cancel(pendingCloud);
      setPreview(null);
      placementIdentity.current = null;
    },
  });

  useOnSceneWriteRetirement(() => {
    cancelTap();
    placementIdentity.current = null;
    setPreview(null);
    setPlaced(null);
  });
  const resetPreview = useEffectEvent(() => {
    cancelTap();
    if (!pendingCloud) placementIdentity.current = null;
    const next = pendingCloud
      ? {
          asset: pendingCloud,
          hit: ORIGIN_HIT,
          resourceKey: resourceKeyForAsset(pendingCloud),
        }
      : null;
    setPreview((current) =>
      next && current?.asset === pendingCloud ? current : next,
    );
  });
  useEffect(() => {
    resetPreview();
  }, [pendingCloud]);
  function showPreview(asset: LibraryAsset, hit: SceneSurfaceHit | null) {
    const resolved = hit ?? ORIGIN_HIT;
    const resourceKey = resourceKeyForAsset(asset);
    setPreview((current) =>
      current?.asset === asset &&
      current.hit.position.every((v, i) => v === resolved.position[i]) &&
      current.hit.normal.every((v, i) => v === resolved.normal[i])
        ? current
        : { asset, hit: resolved, resourceKey },
    );
    return resolved;
  }
  function updatePreview(hit: SceneSurfaceHit | null) {
    if (pendingCloud && pointerAllowed()) showPreview(pendingCloud, hit);
  }
  return {
    showPreview,
    confirm,
    preview: preview?.asset === pendingCloud ? preview : null,
    placed,
    resourceKeyForCloud: (cloudId: string) =>
      transferred[cloudId] ??
      (placedCloud?.id === cloudId ? placed?.resourceKey : undefined),
    finishPlacement: (cloudId: string) => {
      if (placed !== null && placedCloud?.id === cloudId) {
        setTransferred((previous) => ({
          ...previous,
          [cloudId]: placed.resourceKey,
        }));
        setPlaced(null);
      }
    },
    handleControlsChange: () => {
      cancelTap();
      updatePreview(null);
    },
    updatePreview,
    pointerEvents: {
      onPointerDown: (
        hit: SceneSurfaceHit | null,
        event: PlacementPointerEvent,
      ) => {
        if (!pointerAllowed()) return;
        handlePointerDown(hit ?? ORIGIN_HIT, event);
        updatePreview(hit);
      },
      onPointerMove: (
        hit: SceneSurfaceHit | null,
        event: PlacementPointerEvent,
      ) => {
        if (!pointerAllowed()) return;
        updatePreview(hit);
        handlePointerMove(hit ?? ORIGIN_HIT, event);
      },
      onPointerUp: (
        hit: SceneSurfaceHit | null,
        event: PlacementPointerEvent,
      ) => {
        if (!pointerAllowed()) return;
        handlePointerMove(hit ?? ORIGIN_HIT, event);
        handlePointerUp(event);
      },
      onPointerLeave: () => {
        cancelTap();
        updatePreview(null);
      },
      onPointerCancel: () => {
        cancelTap();
        updatePreview(null);
      },
    },
  };
}
