import {
  listPendingCommentSceneDiffs,
  getListSceneObjectsQueryKey,
  getListCommentPinsQueryKey,
} from "@camera-path/api/client/generated/client";
import type { SceneReviewBase } from "@camera-path/store/editor-store";
import type { QueryClient } from "@tanstack/react-query";
import type { SceneApplyAccess } from "./create-comment-scene-apply";
import type { createPendingScenePreviewActions } from "./create-pending-scene-preview-actions";
import { readPendingSceneAssets } from "./read-pending-scene-assets";
import { pendingSceneAssetIdentity } from "./pending-scene-asset-identity";
import { samePendingSceneBase } from "./same-pending-scene-base";

export function connectPendingScenePreview(
  projectId: string,
  client: QueryClient,
  access: SceneApplyAccess,
  readBase: () => SceneReviewBase | null,
  {
    providePendingScenePreview,
    clearPendingScenePreview,
    hasFailedPendingSceneAssets,
  }: Pick<
    ReturnType<typeof createPendingScenePreviewActions>,
    | "providePendingScenePreview"
    | "clearPendingScenePreview"
    | "hasFailedPendingSceneAssets"
  >,
) {
  const key = getListSceneObjectsQueryKey(projectId);
  const pinsKey = getListCommentPinsQueryKey(projectId);
  let request: AbortController | undefined;
  let disposed = false;
  let queued = false;
  let published:
    | {
        base: SceneReviewBase;
        discovery: string;
        assets: string;
      }
    | undefined;
  let retryFailedAssets = false;

  function retire() {
    published = undefined;
    clearPendingScenePreview();
  }

  function refresh() {
    if (disposed || queued || !access.isCurrent()) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed || !access.isCurrent()) return;
      request?.abort();
      const active = new AbortController();
      request = active;
      const signal = AbortSignal.any([active.signal, access.signal]);
      void load(signal).finally(() => {
        if (request === active) request = undefined;
      });
    });
  }

  async function load(signal: AbortSignal) {
    async function discover() {
      const response = await listPendingCommentSceneDiffs(projectId, {
        signal,
        cache: "no-store",
      });
      signal.throwIfAborted();
      if (response.status !== 200 || !access.isCurrent())
        throw new Error("Pending proposals are unavailable.");
      return response.data;
    }
    function retireIfChanged(identity: string) {
      // Another thread's new revision can invalidate the selected thread's
      // combined frame even when its own Apply pair has not changed.
      if (published && published.discovery !== identity) retire();
    }
    try {
      const discovery = await discover();
      if (signal.aborted || !access.isCurrent()) return;
      const identity = JSON.stringify(discovery);
      retireIfChanged(identity);
      let base = readBase();
      if (!base || base.etag !== `"${discovery.scene_revision}"`) {
        await client.invalidateQueries({ queryKey: key, exact: true });
        if (signal.aborted || !access.isCurrent()) return;
        base = readBase();
      }
      if (!base || base.etag !== `"${discovery.scene_revision}"`) {
        retire();
        return;
      }
      const assets = await readPendingSceneAssets(discovery, signal);
      signal.throwIfAborted();
      // Proposal updates do not advance the scene revision. A held asset read
      // must not publish the earlier proposal revision after a replacement.
      const confirmed = discovery.proposals.length
        ? JSON.stringify(await discover())
        : identity;
      if (signal.aborted || !access.isCurrent()) return;
      if (confirmed !== identity) {
        retireIfChanged(confirmed);
        refresh();
        return;
      }
      const fingerprint = pendingSceneAssetIdentity(discovery, assets);
      if (
        published &&
        samePendingSceneBase(published.base, base) &&
        published.discovery === identity &&
        published.assets === fingerprint &&
        !(retryFailedAssets && hasFailedPendingSceneAssets())
      )
        return;
      if (providePendingScenePreview(base, discovery, assets, access)) {
        published = {
          base,
          discovery: identity,
          assets: fingerprint,
        };
        retryFailedAssets = false;
      }
    } catch {
      if (signal.aborted || !access.isCurrent()) return;
      retire();
    }
  }

  let canonical = readBase();
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const next = readBase();
    if (published && !samePendingSceneBase(published.base, next)) retire();
    // Pin invalidation is also the existing comment-event/reconnect path.
    if (
      next?.etag !== canonical?.etag ||
      next?.objects !== canonical?.objects ||
      (event.query.queryKey[0] === pinsKey[0] &&
        event.action.type === "invalidate")
    ) {
      canonical = next;
      refresh();
    }
  });
  function recheck() {
    // A real decode failure may need a fresh lease. Mere URL renewal must not
    // replace a successfully rendered presentation or close its confirmation.
    retryFailedAssets = hasFailedPendingSceneAssets();
    refresh();
  }
  window.addEventListener("focus", recheck);
  window.addEventListener("online", recheck);
  // Proposal-only edits currently have no event. Bound the visible staleness
  // while focused; Apply separately checks the exact pin before sending.
  const interval = window.setInterval(() => {
    if (!request && document.visibilityState === "visible") refresh();
  }, 20_000);
  refresh();
  return () => {
    disposed = true;
    request?.abort();
    unsubscribe();
    window.clearInterval(interval);
    window.removeEventListener("focus", recheck);
    window.removeEventListener("online", recheck);
  };
}
