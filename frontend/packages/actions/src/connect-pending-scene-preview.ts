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

export function connectPendingScenePreview(
  projectId: string,
  client: QueryClient,
  access: SceneApplyAccess,
  readBase: () => SceneReviewBase | null,
  {
    providePendingScenePreview,
    clearPendingScenePreview,
  }: Pick<
    ReturnType<typeof createPendingScenePreviewActions>,
    "providePendingScenePreview" | "clearPendingScenePreview"
  >,
) {
  const key = getListSceneObjectsQueryKey(projectId);
  const pinsKey = getListCommentPinsQueryKey(projectId);
  let request: AbortController | undefined;
  let disposed = false;
  let queued = false;
  let published:
    { objects: SceneReviewBase["objects"]; fingerprint: string } | undefined;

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
    try {
      const discovery = await discover();
      let base = readBase();
      if (!base || base.etag !== `"${discovery.scene_revision}"`) {
        await client.invalidateQueries({ queryKey: key, exact: true });
        if (signal.aborted || !access.isCurrent()) return;
        base = readBase();
      }
      if (!base || base.etag !== `"${discovery.scene_revision}"`) {
        clearPendingScenePreview();
        published = undefined;
        return;
      }
      const assets = await readPendingSceneAssets(discovery, signal);
      // Proposal updates do not advance the scene revision. A held asset read
      // must not publish the earlier proposal revision after a replacement.
      if (
        discovery.proposals.length &&
        JSON.stringify(await discover()) !== JSON.stringify(discovery)
      ) {
        clearPendingScenePreview();
        published = undefined;
        refresh();
        return;
      }
      if (signal.aborted || !access.isCurrent()) return;
      const fingerprint = JSON.stringify([
        discovery,
        [...assets].sort(([a], [b]) => a.localeCompare(b)),
      ]);
      if (
        published?.objects === base.objects &&
        published.fingerprint === fingerprint
      )
        return;
      if (providePendingScenePreview(base, discovery, assets, access))
        published = { objects: base.objects, fingerprint };
    } catch {
      if (signal.aborted || !access.isCurrent()) return;
      clearPendingScenePreview();
      published = undefined;
    }
  }

  let canonical = readBase();
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const next = readBase();
    // Pin invalidation is also the existing comment-event/reconnect path.
    if (
      next?.etag !== canonical?.etag ||
      next?.objects !== canonical?.objects ||
      (event.query.queryKey[0] === pinsKey[0] &&
        event.action.type === "invalidate")
    ) {
      canonical = next;
      published = undefined;
      refresh();
    }
  });
  function recheck() {
    // Let an explicit visit/reconnect retry a file that failed to decode for
    // this same proposal revision, even if its metadata has not changed.
    published = undefined;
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
