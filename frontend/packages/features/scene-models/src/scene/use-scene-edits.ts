import {
  useCloudPlacement,
  useEditorActions,
  useSceneObjectTransform,
} from "@camera-path/actions";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useLibraryCatalog, useSceneModels } from "@camera-path/api/resources";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type {
  SceneEditLifetime,
  SceneEditsPort,
} from "@camera-path/scene-runtime/viewport/viewport-scene-edits";
import { useProjectId } from "@camera-path/store";
import type { EditorTool } from "@camera-path/types/editor-state";
import type { SceneObject } from "@camera-path/types/api";
import { useEffectEvent, useLayoutEffect } from "react";
import { isPlaceableLibraryAsset } from "../lib/is-placeable-library-asset";
import { applyTransformPreview } from "./apply-transform-preview";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import type { useCloudPlacementInteraction } from "./use-cloud-placement-interaction";
import type { useCloudPlacementRaycast } from "./use-cloud-placement-raycast";

export function useSceneEdits({
  models,
  placement,
  raycast,
  transform,
  isReady,
  isBusy,
  writable,
  pointerLock,
}: {
  models: ReturnType<typeof useSceneModels>["data"];
  placement: ReturnType<typeof useCloudPlacementInteraction>;
  raycast: ReturnType<typeof useCloudPlacementRaycast>;
  transform: ReturnType<typeof useSceneObjectTransform>;
  isReady(id: string): boolean;
  isBusy: boolean;
  writable: boolean;
  pointerLock: { current: (() => boolean) | null };
}) {
  const { sceneEdits } = useViewportServices();
  const projectId = useProjectId();
  const actions = useEditorActions();
  const { start, pendingCloud } = useCloudPlacement();
  const { canEdit, userId, pending: authPending } = useAuth();
  const catalog = useLibraryCatalog();

  const read = useEffectEvent(() => ({
    models,
    assets: catalog.data?.data,
    pendingCloud,
    isBusy: isBusy || transform.pending,
  }));
  const getObject = useEffectEvent((id: string) => {
    const geometry =
      models?.data.filter(
        (item) => item.project_id === projectId && !item.light && !item.skybox,
      ) ?? [];
    const object = geometry.find((item) => item.id === id);
    if (
      !object ||
      !isReady(id) ||
      !resolveSceneObjectTransforms(geometry).get(id)?.visible
    )
      throw new Error(
        "Select a visible, loaded geometry placement in this project.",
      );
    return object;
  });
  const show = useEffectEvent(placement.showPreview);
  const savePlacement = useEffectEvent(placement.confirm);
  const pick = useEffectEvent(raycast);
  const startTransform = useEffectEvent(transform.beginReviewed);

  useLayoutEffect(() => {
    if (!writable || !canEdit || !userId || authPending) return;
    let releaseDraft: (() => void) | null = null;
    function begin(lifetime: SceneEditLifetime, selected?: string) {
      lifetime.assertWritable();
      actions.assertSceneEditContext(null, selected);
      if (releaseDraft || read().isBusy)
        throw new Error("Finish the current scene edit first.");
      const revision = Number(
        /^"(\d+)"$/.exec(read().models?.headers.get("ETag") ?? "")?.[1],
      );
      if (
        !Number.isSafeInteger(revision) ||
        revision !== getLatestObservedProjectRevision(projectId)
      )
        throw new Error(
          "Wait for the current project revision before starting a scene preview.",
        );
      return revision;
    }
    function lease(
      lifetime: SceneEditLifetime,
      tool: EditorTool,
      revision: number,
      discard: () => void,
      selected?: string,
    ) {
      const ownsTool = actions.captureSceneEditTool();
      let committing = false;
      function assertContext() {
        lifetime.assertWritable();
        if (releaseDraft !== release || !ownsTool())
          throw new Error("This scene preview is no longer active.");
        actions.assertSceneEditContext(tool, selected);
      }
      function assertCurrent() {
        assertContext();
        if (getLatestObservedProjectRevision(projectId) !== revision)
          throw new Error(
            "Project revision changed; start a new scene preview.",
          );
      }
      function release() {
        if (releaseDraft !== release) return;
        releaseDraft = null;
        unwatch();
        lifetime.signal.removeEventListener("abort", release);
        discard();
      }
      releaseDraft = release;
      const unwatch = actions.watchSceneEditContext(() => {
        try {
          assertContext();
        } catch {
          release();
        }
      });
      lifetime.signal.addEventListener("abort", release, { once: true });
      return {
        ownsTool,
        assertPreview() {
          assertCurrent();
          if (committing)
            throw new Error("This scene preview is already committing.");
        },
        cancel() {
          if (committing)
            throw new Error("This scene preview is already committing.");
          release();
        },
        async commit(
          save: (review: {
            revision: number;
            assertCurrent(): void;
          }) => Promise<SceneObject>,
          validate?: () => void,
        ) {
          if (committing)
            throw new Error("This scene preview is already committing.");
          committing = true;
          try {
            assertCurrent();
            validate?.();
            const object = await save({
              revision,
              assertCurrent() {
                assertCurrent();
                validate?.();
              },
            });
            // A request sent before revocation may already have committed; never retry it.
            lifetime.assertWritable();
            return structuredClone(object);
          } finally {
            release();
          }
        },
      };
    }
    const port: SceneEditsPort = {
      beginPlacement(assetId, lifetime) {
        const revision = begin(lifetime);
        const asset = read().assets?.find(
          (item) =>
            item.id === assetId &&
            isPlaceableLibraryAsset(item) &&
            item.download_url,
        );
        if (!asset)
          throw new Error(
            "Choose a ready, loaded GLB, PLY or SOG Library asset.",
          );
        const pending = start(asset);
        const draft = lease(lifetime, "cloud", revision, () => {
          pointerLock.current = null;
          if (draft.ownsTool()) actions.setActiveTool(null);
        });
        pointerLock.current = draft.ownsTool;
        let hit: ReturnType<typeof show> | null = null;
        return Object.freeze({
          move(point: Parameters<typeof raycast>[0]) {
            draft.assertPreview();
            if (read().pendingCloud !== pending)
              throw new Error(
                "Wait for the placement preview frame before moving it.",
              );
            hit = show(pending, pick(point));
            return structuredClone(hit);
          },
          cancel: draft.cancel,
          async confirm() {
            if (!hit)
              throw new Error(
                "Move the placement preview before confirming it.",
              );
            const reviewedHit = hit;
            return draft.commit(
              async (review) => {
                const result = await savePlacement(
                  pending,
                  reviewedHit,
                  review,
                );
                if (typeof result !== "object")
                  throw new Error("The placement was not saved.");
                return result;
              },
              () => {
                const current = read().assets?.find(
                  (item) => item.id === asset.id,
                );
                if (
                  !current ||
                  !isPlaceableLibraryAsset(current) ||
                  current.primary_file_id !== asset.primary_file_id ||
                  current.format !== asset.format ||
                  current.default_scale !== asset.default_scale ||
                  current.default_offset.some(
                    (v, i) => v !== asset.default_offset[i],
                  ) ||
                  current.default_rotation_deg.some(
                    (v, i) => v !== asset.default_rotation_deg[i],
                  )
                )
                  throw new Error(
                    "The Library asset changed; start a new placement preview.",
                  );
              },
            );
          },
        });
      },
      beginTransform(id, lifetime) {
        const revision = begin(lifetime, id);
        const original = getObject(id);
        let current = applyTransformPreview(original, {});
        const interaction = startTransform(id, current);
        const draft = lease(
          lifetime,
          "object-transform",
          revision,
          interaction.cancel,
          id,
        );
        let changed = false;
        return Object.freeze({
          preview(changes: Parameters<typeof applyTransformPreview>[1]) {
            draft.assertPreview();
            const next = applyTransformPreview(current, changes);
            interaction.change(next);
            current = next;
            changed = true;
            return structuredClone(next);
          },
          cancel: draft.cancel,
          async commit() {
            if (!changed)
              throw new Error(
                "Change the transform preview before committing it.",
              );
            const expected = current;
            return draft.commit(
              async (review) => {
                const result = await interaction.commit(expected, {
                  ...review,
                  expected,
                });
                if (result.status !== 200)
                  throw new Error("The transform was not saved.");
                return result.data;
              },
              () => {
                getObject(id);
              },
            );
          },
        });
      },
    };
    const disconnect = sceneEdits.connect(port);
    return () => {
      disconnect();
      releaseDraft?.();
    };
  }, [
    actions,
    authPending,
    canEdit,
    pointerLock,
    projectId,
    sceneEdits,
    start,
    userId,
    writable,
  ]);
}
