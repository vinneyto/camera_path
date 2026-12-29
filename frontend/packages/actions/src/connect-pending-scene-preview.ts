import {
  listPendingCommentSceneDiffs,
  listPublicPendingScenePreviews,
  getListSceneObjectsQueryKey,
  getListCommentPinsQueryKey,
  getGetProjectQueryKey,
} from "@camera-path/api/client/generated/client";
import type { SceneReviewBase } from "@camera-path/store/editor-store";
import type { QueryClient } from "@tanstack/react-query";
import type { ScenePreviewAccess } from "./scene-preview-types";
import type { createPendingScenePreviewActions } from "./create-pending-scene-preview-actions";
import { readPendingSceneAssets } from "./read-pending-scene-assets";
import { pendingSceneAssetIdentity } from "./pending-scene-asset-identity";
import { samePendingSceneBase } from "./same-pending-scene-base";

export function connectPendingScenePreview(
  projectId: string,
  client: QueryClient,
  access: ScenePreviewAccess,
  readBase: () => SceneReviewBase | null,
  {
    providePendingScenePreview,
    clearPendingScenePreview,
    checkCommentAfterDiscovery,
    recordPendingSceneProposalPins,
    renewPendingSceneAssets,
    confirmPublicSceneAssets,
  }: Pick<
    ReturnType<typeof createPendingScenePreviewActions>,
    | "providePendingScenePreview"
    | "clearPendingScenePreview"
    | "checkCommentAfterDiscovery"
    | "recordPendingSceneProposalPins"
    | "renewPendingSceneAssets"
    | "confirmPublicSceneAssets"
  >,
  publicPreview = false,
) {
  const key = getListSceneObjectsQueryKey(projectId);
  const pinsKey = getListCommentPinsQueryKey(projectId);
  // Keep the generation alive past the last GET: a verified result may still
  // be staged while the comment receipt or its compiled camera is pending.
  let request: { controller: AbortController; pending: boolean } | undefined;
  let disposed = false;
  let queued = false;
  let confirmingFiles: AbortSignal | undefined;
  let authorized: { discovery: string; base: SceneReviewBase } | undefined;
  let refreshingRoute: typeof authorized;
  let published:
    | {
        base: SceneReviewBase;
        discovery: string;
        assets: string;
      }
    | undefined;
  function retire(refresh?: Parameters<typeof clearPendingScenePreview>[0]) {
    published = undefined;
    authorized = undefined;
    refreshingRoute = undefined;
    return clearPendingScenePreview(refresh);
  }

  function refresh() {
    if (disposed || queued || !access.isCurrent()) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed || !access.isCurrent()) return;
      request?.controller.abort();
      const active = { controller: new AbortController(), pending: true };
      request = active;
      const signal = AbortSignal.any([active.controller.signal, access.signal]);
      void load(signal).finally(() => {
        active.pending = false;
      });
    });
  }

  async function load(signal: AbortSignal) {
    async function discover() {
      const response = publicPreview
        ? await listPublicPendingScenePreviews(projectId, {
            signal,
            credentials: "omit",
            cache: "no-store",
          })
        : await listPendingCommentSceneDiffs(projectId, {
            signal,
            cache: "no-store",
          });
      signal.throwIfAborted();
      if (
        response.status !== 200 ||
        !access.isCurrent() ||
        (publicPreview &&
          !(
            "preview_assets" in response.data &&
            Array.isArray(response.data.preview_assets)
          ))
      )
        throw new Error("Pending proposals are unavailable.");
      checkCommentAfterDiscovery(response.data, access, signal);
      return response.data;
    }
    function retireIfChanged(
      discovery: Awaited<ReturnType<typeof discover>>,
      identity: string,
    ) {
      // Another thread's new revision can invalidate the selected thread's
      // combined frame even when its own Apply pair has not changed.
      const current = authorized ?? published ?? refreshingRoute;
      if (
        current &&
        current.discovery !== identity &&
        retire({ refresh: { discovery, access } })
      )
        refreshingRoute = { discovery: identity, base: current.base };
    }
    try {
      const discovery = await discover();
      if (signal.aborted || !access.isCurrent()) return;
      const identity = JSON.stringify(discovery);
      retireIfChanged(discovery, identity);
      // Presence is independent of the canonical scene and asset readiness.
      // A failed read can retire a preview, but isn't evidence of deletion.
      recordPendingSceneProposalPins(discovery, access);
      let base = readBase();
      if (!base || base.etag !== `"${discovery.scene_revision}"`) {
        await Promise.all([
          client.invalidateQueries({ queryKey: key, exact: true }),
          client.invalidateQueries({
            queryKey: getGetProjectQueryKey(projectId),
            exact: true,
          }),
        ]);
        if (signal.aborted || !access.isCurrent()) return;
        base = readBase();
      }
      if (!base || base.etag !== `"${discovery.scene_revision}"`) {
        retire({ revalidate: true });
        return;
      }
      const assets = await readPendingSceneAssets(discovery, signal);
      signal.throwIfAborted();
      checkCommentAfterDiscovery(discovery, access, signal, assets);
      // Proposal updates do not advance the scene revision. A held asset read
      // must not publish the earlier proposal revision after a replacement.
      const confirmed = discovery.proposals.length
        ? await discover()
        : discovery;
      if (signal.aborted || !access.isCurrent()) return;
      const confirmedIdentity =
        confirmed === discovery ? identity : JSON.stringify(confirmed);
      if (confirmedIdentity !== identity) {
        retireIfChanged(confirmed, confirmedIdentity);
        recordPendingSceneProposalPins(confirmed, access);
        refresh();
        return;
      }
      if (
        "preview_assets" in discovery &&
        Array.isArray(discovery.preview_assets)
      ) {
        authorized = { discovery: identity, base };
        const checks = confirmPublicSceneAssets(
          discovery.preview_assets,
          access,
        );
        if (checks) {
          // A periodic discovery can supersede this waiter, not the shared
          // file transfer. Changed or unavailable discovery retires both.
          confirmingFiles = signal;
          try {
            await checks;
          } finally {
            if (confirmingFiles === signal) confirmingFiles = undefined;
          }
          if (signal.aborted || !access.isCurrent()) return;
          const latest = await discover();
          if (signal.aborted || !access.isCurrent()) return;
          const latestIdentity = JSON.stringify(latest);
          if (latestIdentity !== identity) {
            retireIfChanged(latest, latestIdentity);
            recordPendingSceneProposalPins(latest, access);
            refresh();
            return;
          }
          if (!samePendingSceneBase(base, readBase())) return;
        }
      }
      const fingerprint = pendingSceneAssetIdentity(discovery, assets);
      if (
        published &&
        samePendingSceneBase(published.base, base) &&
        published.discovery === identity &&
        published.assets === fingerprint &&
        renewPendingSceneAssets(assets, access)
      )
        return;
      if (
        providePendingScenePreview(
          base,
          discovery,
          assets,
          access,
          undefined,
          signal,
        )
      ) {
        refreshingRoute = undefined;
        published = {
          base,
          discovery: identity,
          assets: fingerprint,
        };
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
    const current = authorized ?? published ?? refreshingRoute;
    if (current && !samePendingSceneBase(current.base, next)) {
      request?.controller.abort();
      retire({ revalidate: true });
    }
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
  window.addEventListener("focus", refresh);
  window.addEventListener("online", refresh);
  // Proposal-only edits currently have no event. Bound the visible staleness
  // while focused; Apply separately checks the exact pin before sending.
  const interval = window.setInterval(() => {
    if (
      (!request?.pending || (confirmingFiles && !confirmingFiles.aborted)) &&
      document.visibilityState === "visible"
    )
      refresh();
  }, 20_000);
  refresh();
  return () => {
    disposed = true;
    request?.controller.abort();
    unsubscribe();
    window.clearInterval(interval);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("online", refresh);
    if (publicPreview) clearPendingScenePreview({ resetPresence: true });
  };
}
