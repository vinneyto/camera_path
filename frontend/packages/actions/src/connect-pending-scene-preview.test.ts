// @vitest-environment happy-dom
import { QueryClient } from "@tanstack/react-query";
import {
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
  listPendingCommentSceneDiffs,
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
  getListSceneObjectsQueryKey: () => ["scene"],
  getListCommentPinsQueryKey: () => ["pins"],
}));
vi.mock("./read-pending-scene-assets", () => ({
  readPendingSceneAssets: vi.fn(),
}));

afterEach(() => vi.resetAllMocks());
const objectId = "202cd23f-b039-44c8-beed-f77bd7faf846";

function setup() {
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
                asset: { asset_id: "asset", file_id: "file" },
              },
            },
          ],
        },
      ],
    } satisfies PendingCommentSceneDiffs,
  }));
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
  metadata.mockResolvedValue(assets("/signed-1"));
  const store = createEditorStore();
  const selection = { kind: "comment", id: "pin" } as const;
  store.setState({ mobilePointSelection: selection });
  const actions = createPendingScenePreviewActions(
    store,
    () => base,
    (id) => id === selection.id,
    () => (access.isCurrent() ? access : undefined),
  );
  const publish = vi.spyOn(actions, "providePendingScenePreview");
  const clear = vi.spyOn(actions, "clearPendingScenePreview");
  const stop = connectPendingScenePreview(
    "project",
    client,
    access,
    () => base,
    actions,
  );
  const preview = () => store.getState().pendingScenePreview!;
  return {
    publish,
    clear,
    metadata,
    discovery,
    assets,
    proposalPins: () => [...store.getState().pendingSceneProposalPins],
    eligible: () => preview()?.status.get("pin")?.revision,
    preview,
    selection,
    actions,
    replace: (value: number) => {
      revision = value;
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

it("keeps known proposal pins through failed discovery but replaces them on a newer empty response", async () => {
  const h = setup();
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    expect(h.proposalPins()).toEqual(["pin"]);
    const sample = await h.discovery.getMockImplementation()!("project");
    if (sample.status !== 200) throw new Error("Expected fixture discovery");
    const held = Promise.withResolvers<typeof sample>();
    h.discovery.mockReturnValueOnce(held.promise);
    await h.invalidate();
    await vi.waitFor(() => expect(h.discovery).toHaveBeenCalledTimes(3));
    h.discovery.mockRejectedValueOnce(new Error("Temporarily unavailable"));
    await h.invalidate();
    await vi.waitFor(() => expect(h.preview()).toBeNull());
    expect(h.proposalPins()).toEqual(["pin"]);

    h.discovery.mockResolvedValueOnce({
      ...sample,
      data: { ...sample.data, proposals: [] },
    });
    await h.invalidate();
    await vi.waitFor(() => expect(h.proposalPins()).toEqual([]));
    held.resolve({
      ...sample,
      data: {
        ...sample.data,
        proposals: sample.data.proposals.map((p) => ({ ...p, pin_id: "old" })),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.proposalPins()).toEqual([]);
    expect(h.preview()?.status.size).toBe(0);
  } finally {
    h.stop();
  }
});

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
    expect(h.proposalPins()).toEqual(["pin"]);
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
