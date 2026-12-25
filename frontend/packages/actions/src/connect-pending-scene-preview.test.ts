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

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
const objectId = "202cd23f-b039-44c8-beed-f77bd7faf846";

function setup(publicPreview = false, panorama = false) {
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
          operations: panorama
            ? [
                {
                  op: "set_skybox",
                  object_id: objectId,
                  asset: { asset_id: "asset", file_id: fileId },
                },
              ]
            : [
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
                format: panorama ? "png" : "glb",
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

it("keeps both public GLB placements in one exact retry transport", async () => {
  const h = setup(true);
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const first = h.preview().presentation;
    const model = first.objects.find(({ id }) => id === objectId)!;
    h.actions.failPendingSceneAsset(first, model);
    await h.invalidate();
    await vi.waitFor(() =>
      expect(h.preview().status.get("pin")?.state).toBe("included"),
    );
    const held = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => held.promise);
    vi.stubGlobal("fetch", fetch);
    const stamp = h.preview().presentation;
    const left = new AbortController();
    const right = new AbortController();
    // Both placements independently reach the exact same scoped URL.
    const acquire = (signal: AbortSignal) =>
      h.actions.readPendingSceneAsset(stamp, model.download_url!, signal)!;
    const a = acquire(left.signal);
    const b = acquire(right.signal);
    const firstOutcome = a.promise.catch((error: unknown) => error);
    const secondOutcome = b.promise.catch((error: unknown) => error);
    left.abort();
    held.resolve(new Response("shared payload"));
    const bytes = await secondOutcome;
    expect(bytes).toBeInstanceOf(Blob);
    expect(await (bytes as Blob).text()).toBe("shared payload");
    expect(await firstOutcome).toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledOnce();
    b.ready();
    expect(await acquire(new AbortController().signal).promise).toBe(bytes);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    h.stop();
  }
});

it.each([200, 503])(
  "does not redownload a public panorama after failing twice with HTTP %s",
  async (status) => {
    const fetch = vi.fn(async () => new Response("not a PNG", { status }));
    vi.stubGlobal("fetch", fetch);
    const h = setup(true, true);
    try {
      await vi.waitFor(() =>
        expect(h.preview()?.status.get("pin")?.state).toBe(
          "canonical-conflict",
        ),
      );
      expect(fetch).toHaveBeenCalledOnce();
      for (const [event, discoveries] of [
        ["online", 6],
        ["focus", 8],
        ["online", 10],
      ] as const) {
        window.dispatchEvent(new Event(event));
        await vi.waitFor(() =>
          expect(h.publicDiscovery).toHaveBeenCalledTimes(discoveries),
        );
        expect(h.preview()?.status.get("pin")?.state).toBe(
          "canonical-conflict",
        );
      }
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      h.stop();
    }
  },
);

it("keeps a held panorama retry shared until changed discovery retires it", async () => {
  const held = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>(
      () => held.promise,
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const h = setup(true, true);
  try {
    await vi.waitFor(() =>
      expect(h.preview()?.status.get("pin")?.state).toBe("canonical-conflict"),
    );
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const transport = fetch.mock.calls[1][1].signal!;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(h.publicDiscovery).toHaveBeenCalledTimes(7));
    expect(transport.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    h.revokeFile();
    await h.invalidate();
    await vi.waitFor(() => expect(transport.aborted).toBe(true));
    held.resolve(new Response("late bytes"));
    expect(
      h.preview()?.presentation.objects.every(({ skybox }) => !skybox) ?? true,
    ).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    h.stop();
  }
});

it("keeps a valid acquired PNG across identical discovery and renderer remount", async () => {
  // The actual decoder is exercised by the mounted browser fixture.
  const png = new Uint8Array(33);
  const view = new DataView(png.buffer);
  view.setUint32(0, 0x89504e47);
  view.setUint32(4, 0x0d0a1a0a);
  view.setUint32(8, 13);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, 2);
  view.setUint32(20, 1);
  view.setUint8(25, 2);
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ close }));
  const fetch = vi.fn(async () => new Response(png));
  vi.stubGlobal("fetch", fetch);
  const h = setup(true, true);
  try {
    await vi.waitFor(() =>
      expect(h.preview()?.status.get("pin")?.state).toBe("included"),
    );
    const { presentation } = h.preview();
    const skybox = presentation.objects.find(({ skybox }) => skybox)!;
    const read = () =>
      h.actions.readPendingSceneAsset(
        presentation,
        skybox.download_url!,
        new AbortController().signal,
      )!;
    const result = await read().promise;
    expect(await result.arrayBuffer()).toEqual(png.buffer);
    expect(result.type).toBe("image/png");
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(h.publicDiscovery).toHaveBeenCalledTimes(5));
    expect(await read().promise).toBe(result);
    expect(fetch).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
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
    const fetch = vi.fn(async () => new Response("payload"));
    vi.stubGlobal("fetch", fetch);
    const complete = h.actions.readPendingSceneAsset(
      recovered,
      model.download_url!,
      new AbortController().signal,
    )!;
    await complete.promise;
    complete.ready();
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
    await expect(
      h.actions.readPendingSceneAsset(
        h.preview().presentation,
        model.download_url!,
        new AbortController().signal,
      )!.promise,
    ).resolves.toBeInstanceOf(Blob);
    expect(fetch).toHaveBeenCalledTimes(2);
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(
      h.actions.readPendingSceneAsset(
        retry,
        download_url!,
        new AbortController().signal,
      )!.promise,
    ).rejects.toThrow("unavailable");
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
      const late = Promise.withResolvers<Response>();
      const fetch = vi.fn(() => late.promise);
      vi.stubGlobal("fetch", fetch);
      const retry = started
        ? h.actions.readPendingSceneAsset(
            attempted,
            model.download_url!,
            new AbortController().signal,
          )
        : undefined;
      const canceled = retry?.promise.catch((error: unknown) => error);
      if (started) {
        expect(fetch).toHaveBeenCalledOnce();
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
      if (retry) {
        late.resolve(new Response("late bytes"));
        expect(await canceled).toMatchObject({ name: "AbortError" });
        retry.ready();
      }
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
    const held = Promise.withResolvers<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(held.promise)
      .mockImplementation(async () => new Response("replacement"));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const attempt = h.actions.readPendingSceneAsset(
      attempted,
      url,
      controller.signal,
    )!;
    controller.abort();
    await expect(attempt.promise).rejects.toMatchObject({ name: "AbortError" });
    held.resolve(new Response("late bytes"));
    await expect(
      h.actions.readPendingSceneAsset(
        attempted,
        url,
        new AbortController().signal,
      )!.promise,
    ).rejects.toThrow("unavailable");
    expect(fetch).toHaveBeenCalledOnce();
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
    await expect(
      h.actions.readPendingSceneAsset(
        replacement,
        next.download_url!,
        new AbortController().signal,
      )!.promise,
    ).resolves.toBeInstanceOf(Blob);
    expect(fetch).toHaveBeenCalledTimes(2);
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
