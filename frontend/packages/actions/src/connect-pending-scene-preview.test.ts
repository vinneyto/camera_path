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
import { afterEach, expect, it, vi } from "vitest";
import { connectPendingScenePreview } from "./connect-pending-scene-preview";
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
              object_id: "new",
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
  let eligible: number | undefined;
  const publish = vi.fn((_base, discovered: PendingCommentSceneDiffs) => {
    eligible = discovered.proposals[0]?.revision;
    return true;
  });
  const clear = vi.fn(() => {
    eligible = undefined;
  });
  const stop = connectPendingScenePreview(
    "project",
    client,
    access,
    () => base,
    {
      providePendingScenePreview: publish,
      clearPendingScenePreview: clear,
      hasFailedPendingSceneAssets: () => false,
    },
  );
  return {
    publish,
    clear,
    metadata,
    discovery,
    assets,
    eligible: () => eligible,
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
    h.metadata.mockResolvedValue(h.assets("/signed-4", "different-file"));
    await h.invalidate();
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledTimes(2));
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
