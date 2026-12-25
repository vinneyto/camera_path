// @vitest-environment happy-dom
import { QueryClient } from "@tanstack/react-query";
import {
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
  listPendingCommentSceneDiffs,
  listPublicPendingScenePreviews,
} from "@camera-path/api/client/generated/client";
import type {
  LibraryAsset,
  PendingCommentSceneDiffs,
  SceneObject,
} from "@camera-path/types/api";
import type { SceneReviewBase } from "@camera-path/store/editor-store";
import { createEditorStore } from "@camera-path/store";
import { afterEach, expect, it, vi } from "vitest";
import { connectPendingScenePreview } from "./connect-pending-scene-preview";
import { createPendingScenePreviewActions } from "./create-pending-scene-preview-actions";
import { readPendingSceneAssets } from "./read-pending-scene-assets";

vi.mock("@camera-path/api/client/generated/client", () => ({
  listPendingCommentSceneDiffs: vi.fn(),
  listPublicPendingScenePreviews: vi.fn(),
  getListSceneObjectsQueryKey: () => ["scene"],
  getListCommentPinsQueryKey: () => ["pins"],
}));
vi.mock("./read-pending-scene-assets", async (original) => ({
  readPendingSceneAssets: vi.fn(
    (await original<typeof import("./read-pending-scene-assets")>())
      .readPendingSceneAssets,
  ),
}));

afterEach(() => vi.resetAllMocks());
const objectId = "202cd23f-b039-44c8-beed-f77bd7faf846";

function setup(publicPreview = false) {
  const client = new QueryClient();
  const pinKey = getListCommentPinsQueryKey("project");
  client.setQueryData(pinKey, []);
  const sceneKey = getListSceneObjectsQueryKey("project");
  const saved: SceneObject = {
    id: "mesh",
    project_id: "project",
    name: "saved",
    sort_order: 0,
    library_asset_id: "another-asset",
    library_asset_file_id: "another-file",
    format: "glb",
    download_url: "/old-scene-url",
    parent_id: null,
    visible: true,
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
  };
  let base: SceneReviewBase | null = { objects: [saved], etag: '"7"' };
  const owner = new AbortController();
  const access = {
    projectId: "project",
    subject: "editor",
    signal: owner.signal,
    isCurrent: () => !owner.signal.aborted,
  };
  let revision = 1;
  let fileId = "file";
  let fileAvailable = true;
  const discovery = vi.mocked(listPendingCommentSceneDiffs);
  discovery.mockImplementation(async () => ({
    status: 200,
    headers: new Headers(),
    data: {
      scene_revision: 7,
      protected_object_ids: [],
      proposals: [
        {
          pin_id: "pin",
          revision,
          state: "draft",
          receipt: null,
          operations: [
            {
              op: "create_model",
              object_id: objectId,
              data: {
                name: "mesh",
                asset: { asset_id: "asset", file_id: fileId },
              },
            },
          ],
        },
      ],
    } satisfies PendingCommentSceneDiffs,
  }));
  const publicDiscovery = vi.mocked(listPublicPendingScenePreviews);
  publicDiscovery.mockImplementation(async (...args) => {
    const response = await discovery.getMockImplementation()!(...args);
    if (response.status !== 200) throw new Error("Unexpected test response");
    return {
      ...response,
      data: {
        ...response.data,
        preview_assets: fileAvailable
          ? [
              {
                asset_id: "asset",
                file_id: fileId,
                format: "glb",
                size_bytes: 42,
                download_url: `/api/v1/projects/project/public-comment-scene-diffs/pin/${revision}/files/asset/${fileId}`,
              },
            ]
          : [],
      },
    };
  });
  const metadata = vi.mocked(readPendingSceneAssets);
  const assets = (download_url: string, fileId = "file") =>
    new Map([
      [
        "asset",
        {
          id: "asset",
          status: "ready",
          primary_file_id: "file",
          files: [{ id: fileId, format: "glb", size_bytes: 42, download_url }],
        } as LibraryAsset,
      ],
    ]);
  if (!publicPreview) metadata.mockResolvedValue(assets("/signed-1"));
  const store = createEditorStore();
  const selection = { kind: "comment", id: "pin" } as const;
  store.setState({ mobilePointSelection: selection });
  const actions = createPendingScenePreviewActions(
    store,
    () => base,
    (id) => id === selection.id,
    () => (!publicPreview && access.isCurrent() ? access : undefined),
  );
  const publish = vi.spyOn(actions, "providePendingScenePreview");
  const clear = vi.spyOn(actions, "clearPendingScenePreview");
  const stop = connectPendingScenePreview(
    "project",
    client,
    access,
    () => base,
    actions,
    publicPreview,
  );
  const preview = () => store.getState().pendingScenePreview!;
  return {
    publish,
    clear,
    metadata,
    discovery,
    publicDiscovery,
    assets,
    eligible: () => preview()?.status.get("pin")?.revision,
    preview,
    selection,
    actions,
    replace: (value: number) => {
      revision = value;
    },
    replaceFile: (value: string) => {
      fileId = value;
    },
    revokeFile: () => {
      fileAvailable = false;
    },
    revokeProject: () => {
      owner.abort();
      actions.clearPendingScenePreview();
    },
    renewCanonicalUrl: () => {
      base = {
        objects: [{ ...saved, download_url: "/new-scene-url" }],
        etag: '"7"',
      };
      client.setQueryData(sceneKey, base);
    },
    invalidate: () => {
      client.setQueryData(pinKey, []);
      return client.invalidateQueries({ queryKey: pinKey });
    },
    stop: () => {
      owner.abort();
      stop();
      client.clear();
    },
  };
}

it("retires an old presentation before awaiting newly discovered assets and cannot publish an aborted read", async () => {
  const h = setup();
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const held = Promise.withResolvers<Map<string, LibraryAsset>>();
    h.metadata.mockReturnValueOnce(held.promise);
    h.replace(2);
    await h.invalidate();
    await vi.waitFor(() => expect(h.metadata).toHaveBeenCalledTimes(2));
    expect(h.eligible()).toBeUndefined();
    expect(h.clear).toHaveBeenCalledOnce();
    h.replace(3);
    await h.invalidate();
    await vi.waitFor(() => expect(h.eligible()).toBe(3));
    held.resolve(h.assets("/retired"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      h.publish.mock.calls.map(([, data]) => data.proposals[0]?.revision),
    ).toEqual([1, 3]);
    expect(h.clear).toHaveBeenCalledOnce();
  } finally {
    h.stop();
  }
});

it("does not reset confirmation for a signed URL refresh, including focus and invalidation", async () => {
  const h = setup();
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const confirmed = h.preview().presentation;
    h.actions.recordPendingSceneFrame(confirmed, true);
    const reviewedPair = () =>
      h.actions.getPendingReviewedPair(confirmed, h.selection);
    expect(reviewedPair()).toMatchObject({ pinId: "pin", revision: 1 });
    h.metadata.mockResolvedValue(h.assets("/signed-2"));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(h.discovery).toHaveBeenCalledTimes(4));
    expect(h.eligible()).toBe(1);
    expect(h.publish).toHaveBeenCalledOnce();
    h.metadata.mockResolvedValue(h.assets("/signed-3"));
    h.renewCanonicalUrl();
    await h.invalidate();
    await vi.waitFor(() => expect(h.discovery).toHaveBeenCalledTimes(6));
    expect(h.publish).toHaveBeenCalledOnce();
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.preview().presentation).toBe(confirmed);
    expect(h.preview().rendered).toBe(true);
    expect(
      confirmed.objects.find(({ id }) => id === objectId)?.download_url,
    ).toBe("/signed-1");
    expect(
      h.actions
        .readPendingSceneRenderObjects(confirmed)
        .find(({ id }) => id === objectId),
    ).toMatchObject({
      library_asset_id: "asset",
      library_asset_file_id: "file",
      download_url: "/signed-3",
    });
    expect(
      reviewedPair()?.objects.find(({ id }) => id === objectId),
    ).toMatchObject({
      library_asset_id: "asset",
      library_asset_file_id: "file",
      download_url: "/signed-3",
    });
    h.metadata.mockResolvedValue(h.assets("/signed-4", "different-file"));
    await h.invalidate();
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
    expect(reviewedPair()).toBeNull();
    expect(h.preview().status.get("pin")?.state).toBe("canonical-conflict");
  } finally {
    h.stop();
  }
});

it.each(["polling", "pin invalidation"])(
  "recovers an expired asset lease via %s without waiting for focus",
  async (source) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = setup();
    try {
      await vi.waitFor(() => expect(h.eligible()).toBe(1));
      const { presentation } = h.preview();
      const expired = presentation.objects.find(({ id }) => id === objectId)!;
      h.actions.failPendingSceneAsset(presentation, expired);
      const failed = h.preview();
      expect(failed.status.get("pin")?.state).toBe("canonical-conflict");

      const refresh = async (count: number) => {
        if (source === "polling") await vi.advanceTimersByTimeAsync(20_000);
        else await h.invalidate();
        await vi.waitFor(() =>
          expect(h.discovery).toHaveBeenCalledTimes(count),
        );
      };
      await refresh(4);
      expect(h.preview()).toBe(failed); // Do not retry the same expired URL.

      h.metadata.mockResolvedValue(h.assets("/signed-2"));
      await refresh(6);
      expect(h.preview().status.get("pin")?.state).toBe("included");
      expect(
        h.preview().presentation.objects.find(({ id }) => id === objectId),
      ).toMatchObject({
        library_asset_file_id: "file",
        download_url: "/signed-2",
      });
      expect(h.preview().rendered).toBe(false);
      const recovered = h.preview().presentation;
      h.actions.recordPendingSceneFrame(recovered, true);
      await refresh(8);
      expect(h.preview().presentation).toBe(recovered);
      expect(h.preview().rendered).toBe(true);
    } finally {
      h.stop();
      vi.useRealTimers();
    }
  },
);

it("does not mistake a newer cached lease for the one that failed in flight", async () => {
  const h = setup();
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const { presentation } = h.preview();
    const expired = presentation.objects.find(({ id }) => id === objectId)!;
    h.metadata.mockResolvedValue(h.assets("/signed-2"));
    await h.invalidate();
    await vi.waitFor(() => expect(h.discovery).toHaveBeenCalledTimes(4));
    expect(h.preview().presentation).toBe(presentation);
    h.actions.failPendingSceneAsset(presentation, expired);
    expect(h.preview().status.get("pin")?.state).toBe("canonical-conflict");
    await h.invalidate();
    await vi.waitFor(() =>
      expect(h.preview().status.get("pin")?.state).toBe("included"),
    );
    expect(
      h.preview().presentation.objects.find(({ id }) => id === objectId)
        ?.download_url,
    ).toBe("/signed-2");
  } finally {
    h.stop();
  }
});

it("rechecks proposal revision after the held read before ever publishing it", async () => {
  const h = setup();
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const held = Promise.withResolvers<Map<string, LibraryAsset>>();
    h.metadata.mockReturnValueOnce(held.promise);
    await h.invalidate();
    await vi.waitFor(() => expect(h.metadata).toHaveBeenCalledTimes(2));
    expect(h.eligible()).toBe(1);
    h.replace(2);
    held.resolve(h.assets("/renewed"));
    await vi.waitFor(() => expect(h.eligible()).toBe(2));
    expect(
      h.publish.mock.calls.map(([, data]) => data.proposals[0]?.revision),
    ).toEqual([1, 2]);
    expect(h.clear).toHaveBeenCalledOnce();
  } finally {
    h.stop();
  }
});

it("retries a failed public file at its same scoped URL after fresh discovery", async () => {
  const h = setup(true);
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const { presentation } = h.preview();
    const model = presentation.objects.find(({ id }) => id === objectId)!;
    const saved = presentation.objects.find(({ id }) => id === "mesh")!;
    h.actions.failPendingSceneAsset(presentation, model);
    expect(h.preview().status.get("pin")?.state).toBe("canonical-conflict");
    expect(h.preview().presentation.objects).toEqual([saved]);
    expect(h.publicDiscovery).toHaveBeenCalledTimes(2);

    await h.invalidate();
    await vi.waitFor(() =>
      expect(h.preview().status.get("pin")?.state).toBe("included"),
    );
    expect(h.preview().presentation.objects).toEqual([saved, model]);
    expect(h.discovery).not.toHaveBeenCalled();
    expect(h.publicDiscovery).toHaveBeenLastCalledWith(
      "project",
      expect.objectContaining({ credentials: "omit", cache: "no-store" }),
    );
    const recovered = h.preview().presentation;
    const complete = h.actions.beginPendingSceneAssetLoad(
      recovered,
      model.download_url!,
    );
    expect(complete).toBeTypeOf("function");
    if (complete) complete(true);
    if (complete) complete(false); // Cleanup of a healthy owner is not a failure.
    h.actions.recordPendingSceneFrame(recovered, true);
    await h.invalidate();
    await vi.waitFor(() => expect(h.publicDiscovery).toHaveBeenCalledTimes(6));
    expect(h.preview().presentation).toBe(recovered);
    expect(h.preview().rendered).toBe(true);
    expect(h.actions.getPendingReviewedPair(recovered, h.selection)).toBeNull();
    h.publicDiscovery.mockRejectedValueOnce(new Error("unavailable"));
    await h.invalidate();
    await vi.waitFor(() => expect(h.preview()).toBeNull());
    await h.invalidate();
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    expect(h.preview().status.get("pin")?.state).toBe("included");
    expect(
      h.actions.beginPendingSceneAssetLoad(
        h.preview().presentation,
        model.download_url!,
      ),
    ).toBeUndefined();
  } finally {
    h.stop();
  }
});

it("does not repeat a failed public retry across overlapping and later refreshes", async () => {
  const h = setup(true);
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const fail = () => {
      const { presentation } = h.preview();
      h.actions.failPendingSceneAsset(
        presentation,
        presentation.objects.find(({ id }) => id === objectId)!,
      );
      expect(h.preview().status.get("pin")?.state).toBe("canonical-conflict");
    };
    fail();
    const held =
      Promise.withResolvers<Awaited<ReturnType<typeof h.publicDiscovery>>>();
    const discover = h.publicDiscovery.getMockImplementation()!;
    h.publicDiscovery.mockReturnValueOnce(held.promise);
    await h.invalidate();
    await vi.waitFor(() => expect(h.publicDiscovery).toHaveBeenCalledTimes(3));
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() =>
      expect(h.preview().status.get("pin")?.state).toBe("included"),
    );
    const retry = h.preview().presentation;
    const { download_url } = retry.objects.find(({ id }) => id === objectId)!;
    expect(
      h.actions.beginPendingSceneAssetLoad(retry, download_url!),
    ).toBeTypeOf("function");
    fail();
    const exhausted = h.preview();
    held.resolve(await discover(...h.publicDiscovery.mock.calls[2]));
    await h.invalidate();
    await vi.waitFor(() => expect(h.publicDiscovery).toHaveBeenCalledTimes(7));
    expect(h.preview()).toBe(exhausted);
    expect(
      h.preview().presentation.objects.some(({ id }) => id === objectId),
    ).toBe(false);

    // A temporary mixed-version/read error must not reset the spent retry.
    const legacy = await discover(...h.publicDiscovery.mock.calls[2]);
    if (legacy.status !== 200) throw new Error("Unexpected test response");
    Reflect.deleteProperty(legacy.data, "preview_assets");
    h.publicDiscovery.mockResolvedValueOnce(legacy);
    await h.invalidate();
    await vi.waitFor(() => expect(h.preview()).toBeNull());
    await h.invalidate();
    await vi.waitFor(() =>
      expect(h.preview()?.status.get("pin")?.state).toBe("canonical-conflict"),
    );
  } finally {
    h.stop();
  }
});

it.each([true, false])(
  "retires a public preview with an identical rediscovery (retry started: %s)",
  async (started) => {
    const h = setup(true);
    try {
      await vi.waitFor(() => expect(h.eligible()).toBe(1));
      const { presentation } = h.preview();
      const model = presentation.objects.find(({ id }) => id === objectId)!;
      h.actions.failPendingSceneAsset(presentation, model);
      await h.invalidate();
      await vi.waitFor(() =>
        expect(h.preview().status.get("pin")?.state).toBe("included"),
      );
      const attempted = h.preview().presentation;
      const settle = started
        ? h.actions.beginPendingSceneAssetLoad(attempted, model.download_url!)
        : undefined;
      if (started) {
        expect(settle).toBeTypeOf("function");
        await h.invalidate();
        await vi.waitFor(() =>
          expect(h.publicDiscovery).toHaveBeenCalledTimes(6),
        );
        expect(h.preview().presentation).toBe(attempted);
      }

      h.publicDiscovery.mockRejectedValueOnce(new Error("unavailable"));
      await h.invalidate();
      await vi.waitFor(() => expect(h.preview()).toBeNull());
      // The retired renderer never reports a failure. Even a late success
      // must not hand the spent retry back to the next owner.
      if (settle) settle(true);
      await h.invalidate();
      await vi.waitFor(() => expect(h.preview()).not.toBeNull());
      expect(h.preview().status.get("pin")?.state).toBe(
        started ? "canonical-conflict" : "included",
      );
      expect(
        h.preview().presentation.objects.some(({ id }) => id === objectId),
      ).toBe(!started);
    } finally {
      h.stop();
    }
  },
);

it("does not give a new renderer a retry spent by an aborted owner", async () => {
  const h = setup(true);
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const { presentation } = h.preview();
    const model = presentation.objects.find(({ id }) => id === objectId)!;
    h.actions.failPendingSceneAsset(presentation, model);
    await h.invalidate();
    await vi.waitFor(() =>
      expect(h.preview().status.get("pin")?.state).toBe("included"),
    );
    const attempted = h.preview().presentation;
    const url = model.download_url!;
    const settle = h.actions.beginPendingSceneAssetLoad(attempted, url);
    expect(settle).toBeTypeOf("function");
    if (settle) settle(false);
    expect(h.actions.beginPendingSceneAssetLoad(attempted, url)).toBe(false);
    await h.invalidate();
    await vi.waitFor(() =>
      expect(h.preview().status.get("pin")?.state).toBe("canonical-conflict"),
    );
    h.replace(2);
    await h.invalidate();
    await vi.waitFor(() => expect(h.eligible()).toBe(2));
    const replacement = h.preview().presentation;
    const next = replacement.objects.find(({ id }) => id === objectId)!;
    expect(next.download_url).not.toBe(url);
    expect(
      h.actions.beginPendingSceneAssetLoad(replacement, next.download_url!),
    ).toBeUndefined();
  } finally {
    h.stop();
  }
});

it.each(["revision", "replacement file", "revoked file", "revoked project"])(
  "does not revive the old public failure after %s during refresh",
  async (change) => {
    const h = setup(true);
    try {
      await vi.waitFor(() => expect(h.eligible()).toBe(1));
      const { presentation } = h.preview();
      const old = presentation.objects.find(({ id }) => id === objectId)!;
      h.actions.failPendingSceneAsset(presentation, old);
      const held =
        Promise.withResolvers<Awaited<ReturnType<typeof h.publicDiscovery>>>();
      const discover = h.publicDiscovery.getMockImplementation()!;
      h.publicDiscovery.mockReturnValueOnce(held.promise);
      await h.invalidate();
      await vi.waitFor(() =>
        expect(h.publicDiscovery).toHaveBeenCalledTimes(3),
      );
      const oldDiscovery = await discover(...h.publicDiscovery.mock.calls[2]);
      if (change === "revision") h.replace(2);
      else if (change === "replacement file") h.replaceFile("replacement");
      else if (change === "revoked file") h.revokeFile();
      else h.revokeProject();
      held.resolve(oldDiscovery);
      if (change === "revoked project") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(h.preview()).toBeNull();
        expect(h.publish).toHaveBeenCalledOnce();
        expect(h.publicDiscovery).toHaveBeenCalledTimes(3);
        return;
      }
      await vi.waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
      h.actions.failPendingSceneAsset(presentation, old);
      const current = h
        .preview()
        .presentation.objects.find(({ id }) => id === objectId);
      if (change === "revoked file") {
        expect(current).toBeUndefined();
        expect(h.preview().status.get("pin")?.state).toBe("canonical-conflict");
      } else {
        expect(current?.download_url).not.toBe(old.download_url);
        expect(h.preview().status.get("pin")?.state).toBe("included");
      }
    } finally {
      h.stop();
    }
  },
);
