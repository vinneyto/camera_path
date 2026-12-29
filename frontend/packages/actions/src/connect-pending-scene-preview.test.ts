// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type PropsWithChildren } from "react";
import {
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import {
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
  getLibraryAsset,
  listPendingCommentSceneDiffs,
  listPublicPendingScenePreviews,
} from "@camera-path/api/client/generated/client";
import type {
  LibraryAsset,
  CommentSceneProposal,
  CompiledTrajectory,
  PendingCommentSceneDiffs,
  PublicPendingScenePreviews,
  SceneObject,
} from "@camera-path/types/api";
import type { SceneReviewBase } from "@camera-path/store/editor-store";
import { createEditorStore, ResourceScopeProvider } from "@camera-path/store";
import { afterEach, expect, it, vi } from "vitest";
import { connectPendingScenePreview } from "./connect-pending-scene-preview";
import { createPendingScenePreviewActions } from "./create-pending-scene-preview-actions";
import { readPendingSceneAssets } from "./read-pending-scene-assets";
import { samePendingSceneBase } from "./same-pending-scene-base";
import { useSubmitCommentThreadMessage } from "./mutations/comment-pins/use-submit-comment-thread-message";

vi.mock("@camera-path/api/client/generated/client", async (load) => ({
  ...(await load<typeof import("@camera-path/api/client/generated/client")>()),
  listPendingCommentSceneDiffs: vi.fn(),
  listPublicPendingScenePreviews: vi.fn(),
  getLibraryAsset: vi.fn(),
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
  forgetProjectRevision("project");
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const objectId = "202cd23f-b039-44c8-beed-f77bd7faf846";

it("wires an atomic projection through scoped discovery and the exact reviewed pair from both sides", async () => {
  const saved: SceneObject = {
    id: "source",
    project_id: "project",
    name: "saved",
    sort_order: 0,
    library_asset_id: "source-asset",
    library_asset_file_id: "source-file",
    format: "glb",
    download_url: "/saved-original",
    parent_id: null,
    visible: true,
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
  };
  const neighbor = { ...saved, id: "neighbor", sort_order: 1 };
  const matrix = [1, 0, 0, 0, 0.3, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1];
  const part = {
    ...saved,
    id: objectId,
    sort_order: 2,
    parent_id: saved.id,
    library_asset_id: "derived",
    library_asset_file_id: "exact-part",
    local_matrix: matrix,
    position: [5, 6, 7] as SceneObject["position"],
    download_url: null,
  };
  const ref = {
    asset_id: "derived",
    file_id: "exact-part",
    format: "glb" as const,
  };
  const scoped =
    "/api/v1/projects/project/public-comment-scene-diffs/pin/1/files/derived/exact-part";
  const discovery: PendingCommentSceneDiffs = {
    scene_revision: 7,
    protected_object_ids: [saved.id],
    proposals: [
      {
        pin_id: "pin",
        proposal_id: "pin",
        pin_ids: ["pin"],
        revision: 1,
        state: "draft",
        receipt: null,
        operations: [{ op: "decompose_glb", object_id: saved.id }],
        projection: {
          scene_revision: 7,
          upserts: [
            {
              ...saved,
              library_asset_id: null,
              library_asset_file_id: null,
              format: null,
              group: true,
              download_url: null,
            },
            part,
          ],
          removed_object_ids: [],
          required_files: [ref],
        },
      },
      {
        pin_id: "sibling",
        proposal_id: "sibling",
        pin_ids: ["sibling"],
        revision: 1,
        state: "draft",
        receipt: null,
        operations: [
          {
            op: "update_model",
            object_id: neighbor.id,
            changes: { name: "independent" },
          },
        ],
      },
    ],
  };
  const library = vi.mocked(getLibraryAsset);
  for (const guest of [true, false]) {
    library.mockClear();
    let available = false;
    const asset: LibraryAsset = {
      id: "derived",
      name: "parts",
      status: "ready",
      format: "glb",
      created_at: "",
      size_bytes: 20,
      tags: [],
      primary_file_id: "decoy",
      default_scale: 1,
      default_offset: [0, 0, 0],
      default_rotation_deg: [0, 0, 0],
      files: [],
    };
    library.mockImplementation(async () => ({
      status: 200,
      headers: new Headers(),
      data: {
        ...asset,
        files: [
          {
            id: "decoy",
            download_url: "/decoy",
            size_bytes: 10,
            format: "glb",
          },
          ...(available
            ? [
                {
                  id: ref.file_id,
                  download_url: "/editor-exact",
                  size_bytes: 10,
                  format: "glb" as const,
                },
              ]
            : []),
        ],
      },
    }));
    vi.mocked(listPendingCommentSceneDiffs).mockResolvedValue({
      status: 200,
      headers: new Headers(),
      data: discovery,
    });
    vi.mocked(listPublicPendingScenePreviews).mockImplementation(async () => ({
      status: 200,
      headers: new Headers(),
      data: {
        ...discovery,
        preview_assets: available
          ? [{ ...ref, size_bytes: 10, download_url: scoped }]
          : [],
      } satisfies PublicPendingScenePreviews,
    }));
    const client = new QueryClient();
    const pinKey = getListCommentPinsQueryKey("project");
    client.setQueryData(pinKey, []);
    const store = createEditorStore();
    const selection = { kind: "comment", id: "pin" } as const;
    store.setState({ mobilePointSelection: selection });
    const base = { objects: [saved, neighbor], etag: '"7"' };
    const owner = new AbortController();
    const access = {
      projectId: "project",
      subject: "editor",
      signal: owner.signal,
      isCurrent: () => !owner.signal.aborted,
    };
    const actions = createPendingScenePreviewActions(
      store,
      () => base,
      () => true,
      () => (guest ? undefined : access),
    );
    const stop = connectPendingScenePreview(
      "project",
      client,
      guest
        ? {
            projectId: access.projectId,
            signal: access.signal,
            isCurrent: access.isCurrent,
          }
        : access,
      () => base,
      actions,
      guest,
    );
    const preview = () => store.getState().pendingScenePreview!;
    try {
      await vi.waitFor(() =>
        expect(preview()?.status.get("pin")?.state).toBe("canonical-conflict"),
      );
      expect(preview().presentation.objects).toEqual([
        saved,
        { ...neighbor, name: "independent" },
      ]);
      expect(
        actions.getPendingReviewedPair(preview().presentation, selection),
      ).toBeNull();
      available = true;
      await client.invalidateQueries({ queryKey: pinKey });
      await vi.waitFor(() =>
        expect(preview()?.status.get("pin")?.state).toBe("included"),
      );
      const after = preview().presentation;
      expect(after.objects[0]).toMatchObject({
        id: saved.id,
        group: true,
        download_url: null,
      });
      expect(after.objects[2]).toMatchObject({
        id: objectId,
        local_matrix: matrix,
        download_url: guest ? scoped : "/editor-exact",
      });
      expect(after.draftPlacements?.has(objectId)).toBe(true);
      expect(after.recreatedIds?.has(saved.id)).toBe(false);
      const pair = actions.getPendingReviewedPair(after, selection);
      if (guest) {
        expect(library).not.toHaveBeenCalled();
        expect(vi.mocked(listPublicPendingScenePreviews)).toHaveBeenCalledWith(
          "project",
          expect.objectContaining({ credentials: "omit" }),
        );
        expect(
          actions.publicSceneAssetAuthorization(after, scoped),
        ).toBeDefined();
        expect(pair).toBeNull();
      } else {
        expect(library.mock.calls.map(([id]) => id)).toEqual([
          "derived",
          "derived",
        ]);
        expect(pair).toMatchObject({
          etag: '"7"',
          pinId: "pin",
          revision: 1,
          structural: true,
        });
        expect(pair?.objects[1]).toBe(neighbor);
      }
      actions.setPendingScenePreviewSide(selection, "before");
      const before = preview().presentation;
      expect(before.objects).toEqual([
        saved,
        { ...neighbor, name: "independent" },
      ]);
      expect(actions.getPendingReviewedPair(after, selection)).toBeNull();
      expect(actions.getPendingReviewedPair(before, selection)).toEqual(pair);
    } finally {
      owner.abort();
      stop();
      client.clear();
    }
  }
});

function setup(publicPreview = false, panorama = false, sibling = false) {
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
  const viewer = {
    projectId: "project",
    signal: owner.signal,
    isCurrent: () => !owner.signal.aborted,
  };
  const access = { ...viewer, subject: "editor" };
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
          proposal_id: "pin",
          pin_ids: ["pin"],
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
        ...(sibling
          ? [
              {
                pin_id: "sibling",
                proposal_id: "sibling",
                pin_ids: ["sibling"],
                revision: 1,
                state: "draft" as const,
                receipt: null,
                operations: [
                  {
                    op: "update_model" as const,
                    object_id: saved.id,
                    changes: { visible: false },
                  },
                ],
              },
            ]
          : []),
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
    (id) => id === selection.id || id === "route",
    () => (!publicPreview && access.isCurrent() ? access : undefined),
    undefined,
    (previous, revision) => {
      const current = base;
      if (
        !current ||
        (current.etag !== previous.etag &&
          current.etag !== `"${revision + 1}"`) ||
        !samePendingSceneBase(previous, { ...current, etag: previous.etag })
      )
        return;
      // These connector probes assume the paired compiled read is ready. The
      // mounted host tests vary this independently of scene and discovery.
      const camera = routeProposal().camera_projection!.trajectory!.before;
      return {
        base: current,
        camera: {
          ...camera,
          revision: Number(current.etag.slice(1, -1)),
          position_segments: [],
          duration_seconds: 0,
          total_length: 0,
        },
      };
    },
  );
  const publish = vi.spyOn(actions, "providePendingScenePreview");
  const clear = vi.spyOn(actions, "clearPendingScenePreview");
  const stop = connectPendingScenePreview(
    "project",
    client,
    publicPreview ? viewer : access,
    () => base,
    actions,
    publicPreview,
  );
  const preview = () => store.getState().pendingScenePreview!;
  return {
    publish,
    clear,
    client,
    store,
    metadata,
    discovery,
    publicDiscovery,
    assets,
    proposalPins: () => [...store.getState().pendingSceneProposalPins],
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
    advanceCanonical: (etag = '"8"', changed = false) => {
      base = {
        objects: [changed ? { ...saved, visible: false } : saved],
        etag,
      };
      client.setQueryData(sceneKey, base);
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

it("keeps the qualified After while a dispatched peer create advances the saved revision before discovery", async () => {
  const h = setup();
  try {
    await vi.waitFor(() => expect(h.eligible()).toBe(1));
    const after = h.preview().presentation;
    h.actions.recordPendingSceneFrame(after, true, null, () => true);
    const hit = h.actions.readCommentPreviewHit(after, objectId)!;
    expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(true);
    const finish = h.actions.beginCommentAfterRefresh?.("project", 7, {
      preview_hit: { proposal_id: "pin", revision: 1 },
    });
    const oldDiscovery = h.discovery.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    h.discovery.mockImplementation(async (...args) => {
      await held;
      const response = await oldDiscovery(...args);
      if (response.status !== 200) throw new Error("Expected 200");
      const [proposal] = response.data.proposals;
      return {
        ...response,
        data: {
          ...response.data,
          scene_revision: 8,
          proposals: [
            { ...proposal, pin_id: "new-peer", pin_ids: ["new-peer", "pin"] },
          ],
        },
      };
    });
    h.advanceCanonical();
    expect(h.preview()).toBeNull();
    expect(h.store.getState().heldCommentAfter).toBe(after);
    expect(h.actions.getPendingReviewedPair(after, h.selection)).toBeNull();
    expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(false);
    expect(h.actions.readCommentPreviewHit(after, objectId)).toBeUndefined();
    finish?.({ revision: 8, pinId: "new-peer" });
    expect(h.store.getState().heldCommentAfter).toBe(after);
    release();
    await vi.waitFor(() => expect(h.preview()?.etag).toBe('"8"'));
    expect(h.store.getState().heldCommentAfter).toBeNull();
    expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(false);
    expect(h.actions.getPendingReviewedPair(after, h.selection)).toBeNull();
    expect(
      h.actions.getPendingReviewedPair(h.preview().presentation, h.selection)
        ?.pinIds,
    ).toEqual(["new-peer", "pin"]);
  } finally {
    h.stop();
  }
});

it.each([
  "proposal",
  "removal",
  "file-revocation",
  "canonical",
  "newer",
  "renderer",
  "session",
] as const)(
  "retires the held After on %s and cannot mint a hit from it",
  async (change) => {
    const h = setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      await vi.waitFor(() => expect(h.eligible()).toBe(1));
      const after = h.preview().presentation;
      let rendererCurrent = true;
      h.actions.recordPendingSceneFrame(
        after,
        true,
        null,
        () => rendererCurrent,
      );
      const hit = h.actions.readCommentPreviewHit(after, objectId)!;
      const finish = h.actions.beginCommentAfterRefresh("project", 7, {
        preview_hit: { proposal_id: "pin", revision: 1 },
      });
      expect(finish).toBeTypeOf("function");
      const original = h.discovery.getMockImplementation()!;
      const discovered = await original("project");
      if (discovered.status !== 200) throw new Error("Expected 200");
      const [proposal] = discovered.data.proposals;
      const current = {
        ...discovered,
        data: {
          ...discovered.data,
          scene_revision: 8,
          proposals: [
            { ...proposal, pin_id: "new-peer", pin_ids: ["new-peer", "pin"] },
          ],
        },
      };
      if (change === "proposal")
        current.data.proposals = [{ ...proposal, revision: 2 }];
      if (change === "removal") current.data.proposals = [];
      const retireBeforeConfirmation =
        change === "file-revocation" || change === "proposal";
      const waiting = new Promise<void>(() => {});
      let reads = 0;
      h.discovery.mockImplementation(async () => {
        await held;
        if (retireBeforeConfirmation && reads++) await waiting;
        return current;
      });
      if (change === "file-revocation") h.metadata.mockResolvedValue(new Map());
      h.advanceCanonical();
      expect(h.store.getState().heldCommentAfter).toBe(after);
      if (change === "canonical") {
        h.advanceCanonical('"8"', true);
        h.actions.checkPendingScenePreview();
      } else if (change === "newer") {
        h.advanceCanonical('"9"');
        h.actions.checkPendingScenePreview();
      } else if (change === "renderer") {
        rendererCurrent = false;
        h.actions.checkPendingScenePreview();
      } else if (change === "session") {
        h.revokeProject();
      } else {
        release();
      }
      await vi.waitFor(() =>
        expect(h.store.getState().heldCommentAfter).toBeNull(),
      );
      finish?.({ revision: 8, pinId: "new-peer" });
      expect(h.store.getState().heldCommentAfter).toBeNull();
      expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(false);
      expect(h.actions.getPendingReviewedPair(after, h.selection)).toBeNull();
      expect(h.actions.readCommentPreviewHit(after, objectId)).toBeUndefined();
      if (retireBeforeConfirmation) expect(h.preview()).toBeNull();
    } finally {
      h.stop();
      release();
    }
  },
);

it.each([
  "reply",
  "exact-retry",
  "reviewed",
  "changed-file",
  "session",
  "rebound-display",
  "rebound-composer",
  "camera-restamp",
  "camera-change",
  "camera-clock-change",
  "camera-stale-side",
  "camera-foreign",
  "camera-consistent-foreign",
  "camera-mismatched-project",
  "camera-missing-project",
  "camera-revoked",
] as const)(
  "keeps display-only After at the real append POST boundary (%s)",
  async (mode) => {
    const h = setup();
    const conflictingCamera = mode.startsWith("camera-");
    const selection = conflictingCamera
      ? ({ kind: "comment", id: "route" } as const)
      : h.selection;
    if (conflictingCamera) {
      h.store.setState({ mobilePointSelection: selection });
      const source = h.discovery.getMockImplementation()!;
      h.discovery.mockImplementation(async (...args) => {
        const response = await source(...args);
        if (response.status !== 200) return response;
        const route = routeProposal();
        const camera = route.camera_projection!;
        const trajectory = camera.trajectory!;
        const clock = { duration_seconds: 10 };
        const trajectoryProject =
          mode === "camera-consistent-foreign" ? "foreign" : "project";
        const [model] = response.data.proposals;
        return {
          ...response,
          data: {
            ...response.data,
            proposals: [
              {
                ...model,
                operations: [
                  ...model.operations,
                  {
                    op: "set_viewport_background",
                    changes: { light: "#112233" },
                  },
                ],
              },
              {
                ...route,
                operations: [
                  ...route.operations,
                  {
                    op: "set_viewport_background",
                    changes: { light: "#445566" },
                  },
                ],
                camera_projection: {
                  ...camera,
                  trajectory: {
                    before: {
                      ...trajectory.before,
                      timeline: clock,
                      project_id: trajectoryProject,
                    },
                    after: {
                      ...trajectory.after,
                      timeline: clock,
                      project_id: trajectoryProject,
                    },
                  },
                },
              },
            ],
          },
        };
      });
    }
    const discoveryGate = Promise.withResolvers<void>();
    const secondDiscovery = Promise.withResolvers<void>();
    const post = Promise.withResolvers<Response>();
    const clientMessageId = "4969366c-fe26-4d83-a117-38c402f6a195";
    const submission = {
      kind: "append" as const,
      pinId: selection.id,
      body: { text: "Exact reply", client_message_id: clientMessageId },
      ...(mode === "reviewed" && { reviewedSessionId: "reviewed-session" }),
    };
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: h.client },
        createElement(
          ResourceScopeProvider,
          { projectId: "project" } as Parameters<
            typeof ResourceScopeProvider
          >[0],
          children,
        ),
      );
    }
    const { result, unmount } = renderHook(
      () => useSubmitCommentThreadMessage(h.actions),
      { wrapper: Wrapper },
    );
    const fetch = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockReturnValue(post.promise);
    vi.stubGlobal("fetch", fetch);
    let response: ReturnType<typeof result.current.submit> | undefined;
    try {
      await vi.waitFor(() => expect(h.eligible()).toBe(1));
      const after = h.preview().presentation;
      if (conflictingCamera) {
        expect(h.preview().status.get(selection.id)).toMatchObject(
          mode === "camera-consistent-foreign"
            ? {
                state: "canonical-conflict",
                reason: expect.stringMatching(/trajectory/),
              }
            : {
                state: "preview-conflict",
                reason: expect.stringMatching(/viewport appearance/),
              },
        );
        expect(after.trajectory).toBeUndefined();
        expect(after.appearance?.background?.light).toBe("#112233");
        expect(after.objects.some(({ id }) => id === objectId)).toBe(true);
      }
      h.actions.recordPendingSceneFrame(after, true, null, () => true);
      const hit = h.actions.readCommentPreviewHit(after, objectId)!;
      expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(true);
      h.client.setQueryData(getListCommentPinsQueryKey("project"), {
        status: 200,
        headers: new Headers({ ETag: '"7"' }),
        data: [
          { id: h.selection.id },
          ...(conflictingCamera ? [{ id: selection.id }] : []),
        ],
      });
      rememberProjectRevision("project", 7);
      if (mode === "exact-retry") {
        fetch.mockRejectedValueOnce(new Error("unacknowledged original"));
        await act(async () => {
          await expect(
            result.current.submit(submission, () => {}),
          ).rejects.toThrow("unacknowledged original");
        });
        await vi.waitFor(() => expect(h.preview()?.presentation).toBe(after));
      }
      const old = await h.discovery.getMockImplementation()!("project");
      if (old.status !== 200) throw new Error("Expected 200");
      const successor = { ...old, data: { ...old.data, scene_revision: 8 } };
      if (conflictingCamera) {
        const [model, route] = old.data.proposals;
        const camera = route.camera_projection!;
        const trajectory = camera.trajectory!;
        const after = {
          ...trajectory.after,
          ...((mode === "camera-foreign" ||
            mode === "camera-mismatched-project") && { project_id: "foreign" }),
          ...(mode === "camera-change" && {
            position_segments: routeProposal(1, 8).camera_projection!
              .trajectory!.after.position_segments,
          }),
        };
        const before = {
          ...trajectory.before,
          ...(mode === "camera-foreign" && { project_id: "foreign" }),
          ...(mode === "camera-clock-change" && {
            timeline: { duration_seconds: 11 },
          }),
        };
        if (mode === "camera-missing-project")
          Reflect.deleteProperty(after, "project_id");
        successor.data.proposals = [
          model,
          {
            ...route,
            camera_projection:
              mode === "camera-revoked"
                ? null
                : {
                    ...camera,
                    scene_revision: 8,
                    trajectory: {
                      before: {
                        ...before,
                        revision: mode === "camera-stale-side" ? 7 : 8,
                      },
                      after: { ...after, revision: 8 },
                    },
                  },
          },
        ];
      }
      if (mode === "changed-file") {
        const [proposal] = successor.data.proposals;
        const [op] = proposal.operations;
        if (op.op !== "create_model" || !op.data.asset)
          throw new Error("Expected a preview file");
        successor.data.proposals = [
          {
            ...proposal,
            operations: [
              {
                ...op,
                data: {
                  ...op.data,
                  asset: { ...op.data.asset, file_id: "replacement" },
                },
              },
            ],
          },
        ];
      }
      let discoveryReads = 0;
      h.discovery.mockImplementation(async (_projectId, options) => {
        await discoveryGate.promise;
        options?.signal?.throwIfAborted();
        if ((mode === "changed-file" || conflictingCamera) && discoveryReads++)
          await secondDiscovery.promise;
        return successor;
      });
      act(() => {
        response = result.current.submit(submission, () =>
          mode === "rebound-composer" ? false : undefined,
        );
        if (mode === "rebound-display") {
          h.actions.setPendingScenePreviewSide(h.selection, "before");
          h.actions.setPendingScenePreviewSide(h.selection, "after");
          const replacement = h.preview().presentation;
          expect(replacement).not.toBe(after);
          h.actions.recordPendingSceneFrame(
            replacement,
            true,
            null,
            () => true,
          );
          expect(
            h.actions.readCommentPreviewHit(replacement, objectId),
          ).toBeDefined();
        }
      });
      await vi.waitFor(() =>
        expect(fetch).toHaveBeenCalledTimes(mode === "exact-retry" ? 2 : 1),
      );
      const [url, init] = fetch.mock.lastCall!;
      expect(url).toBe(
        `/api/v1/projects/project/comment-pins/${selection.id}/thread${mode === "reviewed" ? "/reviewed-send" : ""}`,
      );
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("If-Match")).toBe('"7"');
      expect(JSON.parse(String(init?.body))).toEqual(submission.body);
      h.advanceCanonical(); // fresher read before 201 and discovery reach the client
      expect(h.preview()).toBeNull();
      const rebound = mode === "rebound-display" || mode === "rebound-composer";
      expect(h.store.getState().heldCommentAfter).toBe(rebound ? null : after);
      expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(false);
      expect(h.actions.getPendingReviewedPair(after, h.selection)).toBeNull();

      if (mode === "session") h.revokeProject();
      await act(async () => {
        post.resolve(
          Response.json(
            {
              pin: { id: selection.id },
              message: { id: "message", text: submission.body.text },
            },
            {
              status: 201,
              headers: { ETag: '"8"' },
            },
          ),
        );
        await expect(response).resolves.toMatchObject({
          message: { id: "message" },
        });
      });
      expect(h.store.getState().heldCommentAfter).toBe(
        mode === "session" || rebound ? null : after,
      );
      discoveryGate.resolve();
      if (conflictingCamera) {
        await vi.waitFor(() =>
          expect(h.metadata).toHaveBeenCalledWith(
            successor.data,
            expect.any(AbortSignal),
          ),
        );
        expect(h.preview()).toBeNull();
        expect(h.store.getState().heldCommentAfter).toBe(
          mode === "camera-restamp" ? after : null,
        );
        expect(h.store.getState().mobilePointSelection).toBe(selection);
        secondDiscovery.resolve();
      }
      if (mode === "session" || mode === "changed-file") {
        await vi.waitFor(() =>
          expect(h.store.getState().heldCommentAfter).toBeNull(),
        );
        expect(h.preview()).toBeNull();
      } else {
        await vi.waitFor(() => expect(h.preview()?.etag).toBe('"8"'));
        expect(h.store.getState().heldCommentAfter).toBeNull();
        expect(h.actions.isCommentPreviewHitCurrent(hit)).toBe(false);
        if (conflictingCamera) {
          expect(h.preview().status.get(selection.id)?.state).toBe(
            mode === "camera-foreign" ||
              mode === "camera-consistent-foreign" ||
              mode === "camera-mismatched-project" ||
              mode === "camera-missing-project" ||
              mode === "camera-revoked"
              ? "canonical-conflict"
              : "preview-conflict",
          );
          expect(h.preview().presentation.trajectory).toBeUndefined();
          expect(
            h.actions.getPendingReviewedPair(
              h.preview().presentation,
              selection,
            ),
          ).toBeNull();
          h.store.setState({ mobilePointSelection: h.selection });
        }
        expect(
          h.actions.getPendingReviewedPair(
            h.preview().presentation,
            h.selection,
          )?.etag,
        ).toBe('"8"');
      }
    } finally {
      post.resolve(new Response(null, { status: 503 }));
      h.stop();
      discoveryGate.resolve();
      secondDiscovery.resolve();
      await response?.catch(() => undefined);
      unmount();
    }
  },
);

function routeProposal(revision = 1, z = 4): CommentSceneProposal {
  function compiled(z: number): CompiledTrajectory {
    return {
      project_id: "project",
      revision: 7,
      position_segments: [
        {
          source_segment_id: "segment",
          p0: [-3, 1, z],
          p1: [-1, 1, z],
          p2: [1, 1, z],
          p3: [3, 1, z],
          length: 6,
        },
      ],
      arc_length_table: [],
      total_length: 6,
      duration_seconds: 6,
      camera_track: {
        default_aim: { kind: "follow_path" },
        keyframes: [],
        default_orientation: {},
        orientation_keyframes: [],
        depth_of_field_keyframes: [],
        world_up: [0, 1, 0],
      },
      motion_profile: { default_speed: 1, keyframes: [] },
    };
  }
  return {
    pin_id: "route",
    proposal_id: "route",
    pin_ids: ["route"],
    revision,
    state: "draft",
    receipt: null,
    operations: [
      {
        op: "set_trajectory",
        segments: [{ kind: "spline", id: "segment", anchor_ids: ["a", "b"] }],
      },
    ],
    camera_projection: {
      scene_revision: 7,
      trajectory: { before: compiled(0), after: compiled(z) },
      pipeline: null,
    },
  };
}

it.each(["unchanged Before", "changed After", "deleted", "incompatible"])(
  "retires Apply during held neighbor refresh and handles route %s",
  async (change) => {
    const h = setup();
    const selection = { kind: "comment", id: "route" } as const;
    h.store.setState({ mobilePointSelection: selection });
    let route: CommentSceneProposal | undefined = routeProposal();
    const source = h.discovery.getMockImplementation()!;
    h.discovery.mockImplementation(async (...args) => {
      const sample = await source(...args);
      if (sample.status !== 200 || !route) return sample;
      return {
        ...sample,
        data: { ...sample.data, proposals: [...sample.data.proposals, route] },
      };
    });
    try {
      await vi.waitFor(() =>
        expect(h.preview()?.trajectoryOwner?.pinIds).toEqual(["route"]),
      );
      const before = change === "unchanged Before";
      if (before) h.actions.setPendingScenePreviewSide(selection, "before");
      const original = h.preview().presentation;
      expect(h.actions.getPendingReviewedPair(original, selection)?.pinId).toBe(
        "route",
      );
      const playing = { playing: true, elapsed: 3, pathPosition: 0.5 };
      h.store.setState({
        camera: { cameraMode: "trajectory" },
        playback: playing,
      });

      const held = Promise.withResolvers<ReturnType<typeof h.assets>>();
      h.metadata.mockReturnValueOnce(held.promise);
      h.replace(2);
      await h.invalidate();
      await vi.waitFor(() => expect(h.metadata).toHaveBeenCalledTimes(2));
      expect(h.preview()?.before).toBe(before ? selection : null);
      expect(h.preview()?.presentation.trajectory).toEqual(original.trajectory);
      expect(h.store.getState().camera.cameraMode).toBe("trajectory");
      expect(h.store.getState().playback).toBe(playing);
      expect(h.store.getState().mobilePointSelection).toBe(selection);
      // Check dispatch in orbit separately from the play/camera guard.
      h.store.setState({
        camera: { cameraMode: "orbit" },
        playback: { ...playing, playing: false },
      });
      expect(h.actions.getPendingReviewedPair(original, selection)).toBeNull();
      expect(
        h.actions.getPendingReviewedPair(h.preview().presentation, selection),
      ).toBeNull();
      h.store.setState({
        camera: { cameraMode: "trajectory" },
        playback: playing,
      });

      if (before) {
        held.resolve(h.assets("/signed-2"));
        await vi.waitFor(() => expect(h.eligible()).toBe(2));
        expect(h.preview().before).toBe(selection);
        expect(h.store.getState().playback).toBe(playing);
        expect(h.store.getState().camera.cameraMode).toBe("trajectory");
        h.store.setState({
          camera: { cameraMode: "orbit" },
          playback: { ...playing, playing: false },
        });
        expect(
          h.actions.getPendingReviewedPair(original, selection),
        ).toBeNull();
        expect(
          h.actions.getPendingReviewedPair(h.preview().presentation, selection)
            ?.pinId,
        ).toBe("route");
      } else {
        // A newer discovery supersedes the first held asset request.
        route =
          change === "deleted"
            ? undefined
            : change === "incompatible"
              ? { ...routeProposal(2), camera_projection: null }
              : routeProposal(2, 8);
        const latest = Promise.withResolvers<ReturnType<typeof h.assets>>();
        h.metadata.mockReturnValueOnce(latest.promise);
        await h.invalidate();
        await vi.waitFor(() => expect(h.metadata).toHaveBeenCalledTimes(3));
        expect(h.store.getState().camera.cameraMode).toBe("orbit");
        expect(h.store.getState().playback).toEqual({
          playing: false,
          elapsed: 0,
          pathPosition: 0,
        });
        expect(h.preview()?.presentation.trajectory).toBeUndefined();
        held.resolve(h.assets("/obsolete"));
        if (change === "changed After") {
          latest.resolve(h.assets("/signed-2"));
          await vi.waitFor(() =>
            expect(
              h.preview()?.presentation.trajectory?.position_segments[0]?.p0[2],
            ).toBe(8),
          );
        } else {
          // Failed post-asset discovery cannot restore the retired route.
          h.discovery.mockRejectedValueOnce(new Error("Refresh failed"));
          latest.resolve(h.assets("/signed-2"));
          await vi.waitFor(() => expect(h.discovery).toHaveBeenCalledTimes(5));
          expect(h.preview()).toBeNull();
        }
        expect(
          h.actions.getPendingReviewedPair(original, selection),
        ).toBeNull();
      }
    } finally {
      h.stop();
    }
  },
);

it.each([false, true])(
  "keeps known pins through failed discovery but clears them on a newer empty response (public=%s)",
  async (publicPreview) => {
    const h = setup(publicPreview);
    try {
      await vi.waitFor(() => expect(h.eligible()).toBe(1));
      expect(h.proposalPins()).toEqual(["pin"]);
      const source = publicPreview ? h.publicDiscovery : h.discovery;
      const sample =
        await h.publicDiscovery.getMockImplementation()!("project");
      if (sample.status !== 200) throw new Error("Expected fixture discovery");
      const held = Promise.withResolvers<typeof sample>();
      source.mockReturnValueOnce(held.promise);
      await h.invalidate();
      await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(3));
      source.mockRejectedValueOnce(new Error("Temporarily unavailable"));
      await h.invalidate();
      await vi.waitFor(() => expect(h.preview()).toBeNull());
      expect(h.proposalPins()).toEqual(["pin"]);

      source.mockResolvedValueOnce({
        ...sample,
        data: { ...sample.data, proposals: [] },
      });
      await h.invalidate();
      await vi.waitFor(() => expect(h.proposalPins()).toEqual([]));
      held.resolve({
        ...sample,
        data: {
          ...sample.data,
          proposals: sample.data.proposals.map((p) => ({
            ...p,
            pin_id: "old",
            pin_ids: ["old"],
            proposal_id: "old",
          })),
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.proposalPins()).toEqual([]);
      expect(h.preview()?.status.size).toBe(0);
    } finally {
      h.stop();
    }
  },
);

it("retires the removed representative's public lease and follows the exact survivor URL", async () => {
  const fetcher = vi.fn(
    async (_url: string, _options: RequestInit) =>
      new Response(new Uint8Array([1, 2, 3])),
  );
  vi.stubGlobal("fetch", fetcher);
  const h = setup(true);
  const response = h.publicDiscovery.getMockImplementation()!;
  const oldUrl =
    "/api/v1/projects/project/public-comment-scene-diffs/earlier/1/files/asset/file";
  const newUrl =
    "/api/v1/projects/project/public-comment-scene-diffs/pin/1/files/asset/file?scoped=survivor";
  let removed = false;
  h.publicDiscovery.mockImplementation(async (...args) => {
    const result = await response(...args);
    if (result.status !== 200) throw new Error("Expected fixture discovery");
    return {
      ...result,
      data: {
        ...result.data,
        proposals: result.data.proposals.map((p) => ({
          ...p,
          proposal_id: "shared",
          pin_id: removed ? "pin" : "earlier",
          pin_ids: removed ? ["pin"] : ["earlier", "pin"],
        })),
        preview_assets: result.data.preview_assets.map((file) => ({
          ...file,
          download_url: removed ? newUrl : oldUrl,
        })),
      },
    };
  });
  try {
    await vi.waitFor(() =>
      expect(h.proposalPins()).toEqual(["earlier", "pin"]),
    );
    await vi.waitFor(() =>
      expect(
        h.preview()?.presentation.objects.find(({ id }) => id === objectId)
          ?.download_url,
      ).toBe(oldUrl),
    );
    const stamp = h.preview().presentation;
    const signal = new AbortController().signal;
    const oldLease = h.actions.publicSceneAssetAuthorization(stamp, oldUrl)!;
    const initial = h.actions.readPendingSceneAsset(stamp, oldUrl, signal)!;
    expect(await initial.promise.then((blob) => blob.size)).toBe(3);
    initial.ready();
    h.actions.setPendingScenePreviewSide(h.selection, "before");
    removed = true;
    await h.invalidate();
    await vi.waitFor(() => expect(h.proposalPins()).toEqual(["pin"]));
    await vi.waitFor(() => expect(h.preview()?.before).toBe(h.selection));
    expect(oldLease.aborted).toBe(true);
    await expect(
      h.actions.readPendingSceneAsset(stamp, oldUrl, signal)!.promise,
    ).rejects.toThrow();
    h.actions.setPendingScenePreviewSide(h.selection, "after");
    const active = h.preview().presentation;
    expect(active.objects.filter(({ id }) => id === objectId)).toHaveLength(1);
    expect(active.objects.find(({ id }) => id === objectId)?.download_url).toBe(
      newUrl,
    );
    expect(
      await h.actions
        .readPendingSceneAsset(active, newUrl, signal)!
        .promise.then((blob) => blob.size),
    ).toBe(3);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([oldUrl, newUrl]);
    expect(
      fetcher.mock.calls.every(([, options]) => options.credentials === "omit"),
    ).toBe(true);
  } finally {
    h.stop();
  }
});

it("updates public proposal presence from the post-panorama confirmation before the next refresh", async () => {
  const body = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => body.promise);
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockResolvedValue({ close: vi.fn() }),
  );
  const h = setup(true, true);
  try {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(h.proposalPins()).toEqual(["pin"]);
    expect(h.preview()).toBeNull();
    const latest = await h.publicDiscovery.getMockImplementation()!("project");
    if (latest.status !== 200) throw new Error("Expected fixture discovery");
    h.publicDiscovery
      .mockResolvedValueOnce({
        ...latest,
        data: {
          ...latest.data,
          proposals: latest.data.proposals.map((p) => ({
            ...p,
            pin_id: "late",
            pin_ids: ["late"],
            proposal_id: "late",
          })),
        },
      })
      .mockReturnValueOnce(new Promise(() => {}));
    body.resolve(new Response(panoramaBytes()));
    await vi.waitFor(() => expect(h.publicDiscovery).toHaveBeenCalledTimes(4));
    expect(h.proposalPins()).toEqual(["late"]);
    expect(h.preview()).toBeNull();
  } finally {
    h.stop();
  }
  expect(h.proposalPins()).toEqual([]);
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
    h.actions.recordPendingSceneFrame(confirmed, true, null);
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
      h.actions.recordPendingSceneFrame(recovered, true, null);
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
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response("not a PNG", { status }));
    vi.stubGlobal("fetch", fetch);
    const h = setup(true, true);
    const unrelatedTimers = vi.getTimerCount();
    try {
      await vi.waitFor(() =>
        expect(h.preview()?.status.get("pin")?.state).toBe(
          "canonical-conflict",
        ),
      );
      expect(fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(unrelatedTimers);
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

function panoramaBytes() {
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
  return png;
}

it("bounds a held PNG body without renewing the deadline or stalling a sibling past it", async () => {
  vi.useFakeTimers();
  const body = Promise.withResolvers<Uint8Array>();
  const pull = vi.fn(
    async (stream: ReadableStreamDefaultController<Uint8Array>) => {
      stream.enqueue(await body.promise);
      stream.close();
    },
  );
  const headers = new Response(new ReadableStream({ pull }), {
    headers: { "Content-Type": "image/png" },
  });
  const readBody = vi.spyOn(headers, "blob");
  const retryHeaders = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(headers)
    .mockReturnValueOnce(retryHeaders.promise);
  vi.stubGlobal("fetch", fetch);
  const decode = vi.fn().mockResolvedValue({ close: vi.fn() });
  vi.stubGlobal("createImageBitmap", decode);
  const h = setup(true, true, true);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(readBody).toHaveBeenCalledOnce();
    expect(pull).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    const first = fetch.mock.calls[0][1].signal!;
    expect(h.preview()).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(4_999);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.publicDiscovery).toHaveBeenCalledTimes(6);
    expect(fetch).toHaveBeenCalledOnce();
    expect(first.aborted).toBe(false);
    expect(h.preview()).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(first.aborted).toBe(true);
    expect(h.preview()?.status.get("pin")?.state).toBe("canonical-conflict");
    expect(h.preview().status.get("sibling")?.state).toBe("included");
    expect(
      h.preview().presentation.objects.find(({ id }) => id === "mesh")?.visible,
    ).toBe(false);
    expect(h.publish).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce(); // The post-acquisition fence does not admit a retry.

    await h.invalidate();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe(fetch.mock.calls[0][0]);
    const second = fetch.mock.calls[1][1].signal!;
    // The old body ignores abort and completes during the retry. It cannot
    // start validation or seed a Blob for the new attempt.
    body.resolve(panoramaBytes());
    await vi.advanceTimersByTimeAsync(5_000);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(second.aborted).toBe(false);
    expect(decode).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.aborted).toBe(true);
    const exhausted = h.preview();
    retryHeaders.reject(new Error("late transport failure"));
    await vi.advanceTimersByTimeAsync(20_000); // Includes periodic refresh.
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.preview()).toBe(exhausted);
    expect(exhausted.status.get("pin")?.state).toBe("canonical-conflict");
    expect(exhausted.status.get("sibling")?.state).toBe("included");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    h.stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["deadline", "revocation"])(
  "releases a held browser decode at %s and fences its late bitmap",
  async (end) => {
    vi.useFakeTimers();
    const held = Promise.withResolvers<{ close: () => void }>();
    const decode = vi.fn(() => held.promise);
    vi.stubGlobal("createImageBitmap", decode);
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () => new Response(panoramaBytes()),
    );
    vi.stubGlobal("fetch", fetch);
    const h = setup(true, true, true);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(decode).toHaveBeenCalledOnce();
      expect(h.preview()).toBeNull();
      const activeTimers = vi.getTimerCount();
      if (end === "revocation") {
        h.revokeFile();
        await h.invalidate();
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(activeTimers - 1);
      } else await vi.advanceTimersByTimeAsync(10_000);
      expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
      expect(h.preview()?.status.get("pin")?.state).toBe("canonical-conflict");
      expect(h.preview().status.get("sibling")?.state).toBe("included");
      const published = h.preview();
      const close = vi.fn();
      held.resolve({ close });
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
      expect(h.preview()).toBe(published);
      expect(published.presentation.objects.some(({ skybox }) => skybox)).toBe(
        false,
      );
    } finally {
      h.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("keeps a valid acquired PNG across identical discovery and renderer remount", async () => {
  vi.useFakeTimers();
  const png = panoramaBytes();
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ close }));
  const fetch = vi.fn(async () => new Response(png));
  vi.stubGlobal("fetch", fetch);
  const h = setup(true, true);
  const unrelatedTimers = vi.getTimerCount();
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
    expect(vi.getTimerCount()).toBe(unrelatedTimers);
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
    h.actions.recordPendingSceneFrame(recovered, true, null);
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
