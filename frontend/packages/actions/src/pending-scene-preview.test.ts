import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { createEditorStore } from "@camera-path/store";
import type { SceneReviewBase } from "@camera-path/store/editor-store";
import type { CommentSceneProposal } from "@camera-path/types/api";
import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { createEditorActions } from "./create-editor-actions";

const objectId = "202cd23f-b039-44c8-beed-f77bd7faf846";
const proposal = (
  pin_id: string,
  object_id = objectId,
): CommentSceneProposal => ({
  pin_id,
  receipt: null,
  state: "draft",
  revision: 1,
  operations: [
    {
      op: "create_model",
      object_id,
      data: { name: pin_id, primitive: { type: "cube" } },
    },
  ],
});

it("keeps public rendering and comparison separate from even an available editor authority", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const disconnect = actions.connectSceneReviewAuthority("p", client);
  const editor = actions.getSceneReviewEditor("p")!;
  const base: SceneReviewBase = { objects: [], etag: '"7"' };
  const viewport = actions.connectSceneReview(
    "p",
    () => base,
    undefined,
    undefined,
    true,
  );
  const owner = new AbortController();
  const viewer = {
    projectId: "p",
    signal: owner.signal,
    isCurrent: () => !owner.signal.aborted,
  };
  const selection = { kind: "comment", id: "a" } as const;
  actions.selectMobilePoint(selection);
  expect(
    actions.providePendingScenePreview(
      base,
      {
        scene_revision: 7,
        proposals: [proposal("a")],
        protected_object_ids: [],
      },
      new Map(),
      viewer,
    ),
  ).toBe(true);
  const preview = () => store.getState().pendingScenePreview;
  const after = preview()!.presentation;
  expect(after.objects.map(({ id }) => id)).toEqual([objectId]);
  actions.recordSceneReviewFrame(after, true);
  expect(actions.beginSceneReview("p", "mobile", selection)).toBeNull();
  expect(actions.getPendingReviewedPair(after, selection)).toBeNull();
  const send = vi.fn();
  await actions.dispatchPendingSceneApply(
    after,
    selection,
    send,
    vi.fn(),
    editor,
  );
  expect(send).not.toHaveBeenCalled();
  actions.setPendingScenePreviewSide(selection, "before");
  expect(preview()!.presentation.objects).toEqual([]);
  actions.setPendingScenePreviewSide(selection, "after");
  expect(preview()!.presentation.objects.map(({ id }) => id)).toEqual([
    objectId,
  ]);
  owner.abort();
  viewport.checkCanonical();
  expect(preview()).toBeNull();
  viewport.disconnect();
  disconnect();
});

it("keeps proposal presence across preview loss only within the same editor authority", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  const session = (user_id: string) =>
    client.setQueryData(editorSessionQueryKey, { user_id, username: user_id });
  session("editor");
  const disconnect = actions.connectSceneReviewAuthority("p", client);
  try {
    const presence = () => [...store.getState().pendingSceneProposalPins];
    const discovery = {
      scene_revision: 7,
      proposals: [proposal("a")],
      protected_object_ids: [],
    };
    const first = actions.getSceneReviewEditor("p")!;
    actions.recordPendingSceneProposalPins(discovery, first);
    actions.clearPendingScenePreview();
    expect(presence()).toEqual(["a"]);
    session("other");
    expect(presence()).toEqual([]);
    actions.recordPendingSceneProposalPins(discovery, first);
    expect(presence()).toEqual([]);
    actions.recordPendingSceneProposalPins(
      discovery,
      actions.getSceneReviewEditor("p")!,
    );
    expect(presence()).toEqual(["a"]);
    disconnect();
    expect(presence()).toEqual([]);
  } finally {
    disconnect();
    client.clear();
  }
});

it.each([
  "takeover",
  "editor switch",
  "project switch",
  "asset candidate switch",
  "asset lease availability",
  "asset editor switch",
  "asset renderer switch",
])(
  "binds the display bridge to the verified read and current generation: %s",
  async (ending) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const client = new QueryClient();
    const session = (user_id: string) =>
      client.setQueryData(editorSessionQueryKey, {
        user_id,
        username: user_id,
      });
    session("editor");
    const authority = actions.connectSceneReviewAuthority("p", client);
    let base: SceneReviewBase = { objects: [], etag: '"7"' };
    const assetRead = Promise.withResolvers<void>();
    const refreshAssets = vi.fn<
      (signal: AbortSignal, current: () => boolean) => Promise<void>
    >(() => assetRead.promise);
    const viewport = actions.connectSceneReview(
      "p",
      () => base,
      undefined,
      refreshAssets,
    );
    const access = actions.getSceneReviewEditor("p")!;
    const selection = { kind: "comment", id: "a" } as const;
    const first = proposal("a");
    const other = proposal("b", "b30c7871-dab0-480d-ab15-e462a2f9f3c7");
    function publish(proposals: CommentSceneProposal[]) {
      expect(
        actions.providePendingScenePreview(
          base,
          {
            scene_revision: Number(base.etag.slice(1, -1)),
            proposals,
            protected_object_ids: [],
          },
          new Map(),
          access,
        ),
      ).toBe(true);
      return store.getState().pendingScenePreview!.presentation;
    }
    const handoff = () => store.getState().sceneApplyHandoff;
    actions.selectMobilePoint(selection);
    const visible = publish([first, other]);
    actions.recordSceneReviewFrame(visible, true);
    const pair = actions.getPendingReviewedPair(visible, selection)!;
    const get = Promise.withResolvers<void>();
    const readStarted = Promise.withResolvers<void>();
    const send = vi.fn(async () => ({
      revision: 1,
      reviewed_scene_revision: 7,
      applied_scene_revision: 8,
    }));
    const dispatch = actions.dispatchPendingSceneApply(
      visible,
      selection,
      send,
      async (_pair, _ack, _editor, verify) => {
        readStarted.resolve();
        await get.promise;
        verify?.(base);
        return "applied";
      },
      access,
    );
    await readStarted.promise;
    expect(actions.getPendingReviewedPair(visible, selection)).toBeNull();
    expect(handoff()).toMatchObject({ held: visible });
    const mesh = {
      ...pair.objects[0]!,
      id: "mesh",
      format: "glb" as const,
      primitive: null,
      library_asset_id: "asset",
      library_asset_file_id: "file",
      download_url: ending === "asset lease availability" ? null : "/mesh.glb",
    };
    const saved = [...pair.objects, mesh];
    base = { objects: saved, etag: '"8"' };
    viewport.checkCanonical();
    const unverified = publish([other]);
    actions.completeSceneApplyHandoff(unverified);
    expect(handoff()?.successor).toBeUndefined();
    if (ending === "editor switch") {
      session("another");
      session("editor");
    } else if (ending === "project switch") {
      viewport.disconnect();
      const next = actions.connectSceneReview("other", () => ({
        etag: '"8"',
        objects: [],
      }));
      next.disconnect();
    }
    get.resolve();
    await dispatch;
    expect(send).toHaveBeenCalledOnce();
    if (ending === "takeover") {
      expect(handoff()?.successor).toBe(unverified);
      // The exact earlier candidate's renderer receipt cannot release a newer candidate.
      base = { objects: saved, etag: '"9"' };
      viewport.checkCanonical();
      const current = publish([other]);
      actions.completeSceneApplyHandoff(unverified);
      expect(handoff()?.successor).toBe(current);
      actions.completeSceneApplyHandoff(current);
      expect(current.objects.map(({ id }) => id)).toEqual([
        objectId,
        "mesh",
        other.operations[0]!.object_id,
      ]);
    } else if (ending.startsWith("asset ")) {
      expect(handoff()?.successor).toBe(unverified);
      actions.failSceneApplyAsset(unverified, mesh);
      actions.failSceneApplyAsset(unverified, mesh);
      expect(refreshAssets).toHaveBeenCalledOnce();
      const [signal, ownsCandidate] = refreshAssets.mock.calls[0]!;
      expect(ownsCandidate()).toBe(true);
      expect(handoff()?.assetRecovery).toBe("refreshing");
      const retired = handoff()!;
      if (ending === "asset candidate switch") {
        publish([{ ...other, revision: 2 }]);
      } else if (ending === "asset lease availability") {
        // The authoritative object hasn't changed, but ordinary review still
        // has to retire its old availability snapshot before recomposing.
        const renewed = { ...mesh, download_url: "/mesh.glb" };
        base = {
          ...base,
          objects: [...pair.objects, renewed],
        };
        viewport.checkCanonical();
        expect(store.getState().pendingScenePreview).toBeNull();
        expect(handoff()?.successor).toBeUndefined();
        const exact = base;
        for (const badBase of [
          { ...exact, etag: '"7"' },
          {
            ...exact,
            objects: [
              ...pair.objects,
              { ...renewed, library_asset_file_id: "different" },
            ],
          },
        ]) {
          base = badBase;
          const invalid = publish([other]);
          expect(handoff()?.successor).toBeUndefined();
          actions.completeSceneApplyHandoff(invalid);
          expect(handoff()?.held).toBe(visible);
        }
        base = exact;
        publish([other]);
      } else if (ending === "asset editor switch") {
        session("another");
        session("editor");
      } else {
        viewport.disconnect();
        actions.connectSceneReview("p", () => base).disconnect();
      }
      expect(signal.aborted).toBe(true);
      expect(ownsCandidate()).toBe(false);
      assetRead.resolve();
      await assetRead.promise;
      await actions.retrySceneApplyAssets(retired);
      expect(refreshAssets).toHaveBeenCalledOnce();
      expect(handoff()?.assetRetry).toBeUndefined();
      if (
        ending === "asset candidate switch" ||
        ending === "asset lease availability"
      ) {
        const current = handoff()!.successor!;
        expect(current).toBe(
          store.getState().pendingScenePreview!.presentation,
        );
        expect(current).not.toBe(unverified);
        expect(handoff()?.assetRecovery).toBe("retry");
        expect(actions.failSceneApplyAsset(unverified, mesh)).toBe(false);
        actions.completeSceneApplyHandoff(unverified);
        expect(handoff()?.successor).toBe(current);
        actions.completeSceneApplyHandoff(current);
      }
    }
    expect(handoff()).toBeNull();
    viewport.disconnect();
    authority();
  },
);

it("composes before selection, compares just the selected proposal, and rejects retired frames", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const authority = actions.connectSceneReviewAuthority("p", client);
  const base = { objects: [], etag: '"7"' };
  const viewport = actions.connectSceneReview("p", () => base);
  const access = actions.getSceneReviewEditor("p")!;
  const drafts = [
    proposal("a"),
    proposal("conflict"),
    proposal("b", "b30c7871-dab0-480d-ab15-e462a2f9f3c7"),
  ];
  expect(
    actions.providePendingScenePreview(
      base,
      { scene_revision: 6, proposals: drafts, protected_object_ids: [] },
      new Map(),
      access,
    ),
  ).toBe(false);
  expect(store.getState().pendingScenePreview).toBeNull();
  expect(
    actions.providePendingScenePreview(
      base,
      { scene_revision: 7, proposals: drafts, protected_object_ids: [] },
      new Map(),
      access,
    ),
  ).toBe(true);
  const preview = () => store.getState().pendingScenePreview!;
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual([
    "a",
    "b",
  ]);
  expect(preview().status.get("conflict")?.state).toBe("preview-conflict");
  expect(store.getState().sceneReview).toBeNull();
  expect(store.getState().sceneWriteEpoch).toBe(0);
  const selection = { kind: "comment", id: "a" } as const;
  actions.selectMobilePoint(selection);
  const after = preview().presentation;
  actions.setPendingScenePreviewSide(selection, "before");
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual(["b"]);
  actions.recordSceneReviewFrame(after, true);
  expect(preview().rendered).toBe(false);
  actions.closeMobilePoint(selection);
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual([
    "a",
    "b",
  ]);
  const compatible = drafts.filter(({ pin_id }) => pin_id !== "conflict");
  const publish = (proposals: CommentSceneProposal[]) =>
    actions.providePendingScenePreview(
      base,
      { scene_revision: 7, proposals, protected_object_ids: [] },
      new Map(),
      access,
    );
  publish(compatible);
  actions.selectMobilePoint(selection);
  actions.recordSceneReviewFrame(preview().presentation, true);
  const pair = actions.getPendingReviewedPair(
    preview().presentation,
    selection,
  )!;
  expect(pair.objects.map(({ name }) => name)).toEqual(["a"]);
  const response = Promise.withResolvers<never>();
  const send = vi.fn(() => response.promise);
  const recover = vi.fn();
  const presentationAtDispatch = preview().presentation;
  const dispatch = actions.dispatchPendingSceneApply(
    preview().presentation,
    selection,
    send,
    recover,
    access,
  );
  // Discovery can retire the whole presentation while an already-dispatched
  // POST is in flight. A 409 must still fence this exact pair on republish.
  expect(send).toHaveBeenCalledOnce();
  actions.clearPendingScenePreview();
  expect(store.getState().pendingScenePreview).toBeNull();
  expect(store.getState().sceneApplyHandoff?.held).toBe(presentationAtDispatch);
  response.reject(new ApiError("Rejected by the server", 409));
  await dispatch;
  expect(store.getState().sceneApplyHandoff).toBeNull();
  publish(compatible);
  expect(preview().status.get("a")).toMatchObject({
    state: "canonical-conflict",
    reason: expect.stringMatching(/^Rejected by the server/),
  });
  expect(store.getState().sceneReviewNotice).toMatchObject({
    kind: "rejected",
    conflict: true,
    pinId: "a",
    pair: { etag: '"7"', revision: 1 },
  });
  expect(preview().presentation.objects.map(({ name }) => name)).toEqual(["b"]);
  publish(
    compatible.map((draft) =>
      draft.pin_id === "a" ? { ...draft, revision: 2 } : draft,
    ),
  );
  expect(preview().status.get("a")).toMatchObject({
    state: "included",
    revision: 2,
  });
  expect(store.getState().sceneReviewNotice).toBeNull();
  actions.recordSceneReviewFrame(preview().presentation, true);
  expect(
    actions.getPendingReviewedPair(preview().presentation, selection)?.revision,
  ).toBe(2);
  expect(send).toHaveBeenCalledOnce();
  expect(recover).not.toHaveBeenCalled();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "another",
    username: "another",
  });
  expect(store.getState().pendingScenePreview).toBeNull();
  expect(
    actions.providePendingScenePreview(
      base,
      { scene_revision: 7, proposals: drafts, protected_object_ids: [] },
      new Map(),
      access,
    ),
  ).toBe(false);
  viewport.disconnect();
  authority();
});

it("applies only the exact current Before proposal without acknowledging any After frame", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor",
    username: "editor",
  });
  const disconnect = actions.connectSceneReviewAuthority("p", client);
  let base = { objects: [], etag: '"7"' };
  const viewport = actions.connectSceneReview("p", () => base);
  try {
    const access = actions.getSceneReviewEditor("p")!;
    const selection = { kind: "comment", id: "a" } as const;
    const other = { kind: "comment", id: "b" } as const;
    const drafts = [
      proposal(selection.id),
      proposal(other.id, "b30c7871-dab0-480d-ab15-e462a2f9f3c7"),
    ];
    const publish = () =>
      actions.providePendingScenePreview(
        base,
        { scene_revision: 7, proposals: drafts, protected_object_ids: [] },
        new Map(),
        access,
      );
    const preview = () => store.getState().pendingScenePreview!;
    actions.selectMobilePoint(selection);
    expect(publish()).toBe(true);
    actions.setPendingScenePreviewSide(selection, "before");
    const retired = preview().presentation;
    expect(publish()).toBe(true);
    const { presentation, before, rendered } = preview();
    expect(before).toBe(selection);
    expect(rendered).toBe(false);
    expect(presentation.objects.map(({ name }) => name)).toEqual(["b"]);
    expect(actions.getPendingReviewedPair(retired, selection)).toBeNull();
    expect(actions.getPendingReviewedPair(presentation, other)).toBeNull();
    expect(
      actions.getPendingReviewedPair(presentation, { ...selection }),
    ).toBeNull();
    const pair = actions.getPendingReviewedPair(presentation, selection);
    expect(pair).toMatchObject({ pinId: "a", etag: '"7"', revision: 1 });
    expect(pair?.objects.map(({ name }) => name)).toEqual(["a"]);

    const response = Promise.withResolvers<never>();
    const send = vi.fn(() => response.promise);
    const refresh = vi.fn();
    const dispatch = (stamp = presentation, target = selection) =>
      actions.dispatchPendingSceneApply(stamp, target, send, refresh, access);
    await dispatch(retired);
    await dispatch(presentation, { ...selection });
    expect(send).not.toHaveBeenCalled();
    const pending = dispatch();
    await dispatch();
    expect(send).toHaveBeenCalledExactlyOnceWith(pair);
    expect(preview().before).toBe(selection);
    expect(preview().presentation).toBe(presentation);
    expect(preview().rendered).toBe(false);
    expect(store.getState().sceneApplyHandoff).toBeNull();
    response.reject(new ApiError("Rejected by the server", 409));
    await pending;
    expect(refresh).not.toHaveBeenCalled();
    expect(actions.getPendingReviewedPair(presentation, selection)).toBeNull();
    expect(
      actions.getPendingReviewedPair(preview().presentation, selection),
    ).toBeNull();

    actions.selectMobilePoint(other);
    base = { ...base, etag: '"8"' };
    expect(
      actions.getPendingReviewedPair(preview().presentation, other),
    ).toBeNull();
    client.setQueryData(editorSessionQueryKey, {
      user_id: "different-editor",
      username: "different-editor",
    });
    await dispatch();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    viewport.disconnect();
    disconnect();
  }
});
