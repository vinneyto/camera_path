import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { createEditorStore } from "@camera-path/store";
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
  response.reject(new ApiError("Rejected by the server", 409));
  await dispatch;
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
