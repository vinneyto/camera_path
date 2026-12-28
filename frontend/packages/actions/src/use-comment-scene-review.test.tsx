// @vitest-environment happy-dom
import {
  applyCommentSceneDiff,
  getCommentSceneDiff,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import { createEditorStore, ResourceScopeProvider } from "@camera-path/store";
import type {
  CommentSceneDiff,
  SceneObject,
  ViewportAppearance,
} from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorActionsProvider } from "./actions-provider";
import { createEditorActions } from "./create-editor-actions";
import { useCommentSceneReview } from "./use-comment-scene-review";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true, userId: editor.user_id }),
}));
vi.mock("@camera-path/api/client/generated/client", async (original) => ({
  ...(await original<
    typeof import("@camera-path/api/client/generated/client")
  >()),
  applyCommentSceneDiff: vi.fn(),
  getCommentSceneDiff: vi.fn(),
}));
vi.mock("@camera-path/api/resources/read-scene-review-canonical");

const getProposal = vi.mocked(getCommentSceneDiff);
const send = vi.mocked(applyCommentSceneDiff);
const readCanonical = vi.mocked(readSceneReviewCanonical);
const pin = { kind: "comment", id: "pin-a" } as const;
const pair = { projectId: "project", etag: '"7"', revision: 42 };
const editor = { user_id: "editor-a", username: "editor@example.test" };
const draft: CommentSceneDiff = {
  state: "draft",
  revision: pair.revision,
  receipt: null,
  operations: [{ op: "delete_model", object_id: "old-model" }],
};
const receipt = {
  revision: pair.revision,
  reviewed_scene_revision: 7,
  applied_scene_revision: 8,
};
const applied: CommentSceneDiff = {
  state: "applied",
  revision: pair.revision,
  receipt,
  operations: [],
};

function ok<T>(data: T) {
  return { status: 200 as const, data, headers: new Headers() };
}

function canonical(
  revision: number,
  pinVisible = true,
  appearance?: ViewportAppearance,
) {
  type Snapshot = Awaited<ReturnType<typeof readSceneReviewCanonical>>;
  const etag = `"${revision}"`;
  const objects: SceneObject[] = [];
  const pins: Snapshot["pins"] = pinVisible
    ? [{ id: pin.id } as Snapshot["pins"][number]]
    : [];
  return {
    revision,
    etag,
    objects,
    pins,
    appearance,
    publish: vi.fn(async () => ({ etag, objects, appearance })),
  };
}

function fixture(shared = false, appearance?: ViewportAppearance) {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, editor);
  actions.connectSceneReviewAuthority(pair.projectId, client);
  const objects: SceneObject[] = [];
  const base = { etag: pair.etag, objects };
  const replaceViewport = () =>
    actions.connectSceneReview(pair.projectId, () => base);
  replaceViewport();
  actions.selectMobilePoint(pin);
  const begin = () => actions.beginSceneReview(pair.projectId, "mobile", pin);
  const peer = { kind: "comment", id: "pin-b" } as const;
  const publishShared = (revision = pair.revision) =>
    actions.providePendingScenePreview(
      base,
      {
        scene_revision: 7,
        protected_object_ids: [],
        proposals: [
          {
            ...draft,
            revision,
            operations: [
              {
                op: "create_model",
                object_id: "272dd2d7-160d-4c3b-8edc-c934c2f0e2d0",
                data: { name: "One replacement", primitive: { type: "cube" } },
              },
            ],
            pin_id: pin.id,
            pin_ids: [pin.id, peer.id],
            proposal_id: "shared",
          },
        ],
      },
      new Map(),
      actions.getSceneReviewEditor(pair.projectId)!,
    );
  if (shared) publishShared();
  else {
    actions.provideSceneReview(
      begin()!,
      base,
      objects,
      pair.revision,
      undefined,
      undefined,
      appearance,
    );
    actions.recordSceneReviewFrame(store.getState().sceneReview!.after!);
  }
  const after = store.getState().sceneReview?.after;
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <ResourceScopeProvider projectId={pair.projectId}>
        <QueryClientProvider client={client}>
          <EditorActionsProvider actions={actions}>
            {children}
          </EditorActionsProvider>
        </QueryClientProvider>
      </ResourceScopeProvider>
    );
  }
  const { result } = renderHook(useCommentSceneReview, { wrapper: Wrapper });
  return {
    begin,
    client,
    actions,
    publishShared,
    replaceViewport,
    notice: () => store.getState().sceneReviewNotice?.kind,
    confirm: () =>
      after
        ? result.current.confirm(after)
        : result.current.confirm(
            store.getState().pendingScenePreview!.presentation,
            store.getState().mobilePointSelection as typeof peer | typeof pin,
          ),
    selectPeer: () => actions.selectMobilePoint(peer),
    selectFirst: () => actions.selectMobilePoint(pin),
    selected: () => {
      const current = store.getState().mobilePointSelection;
      return current?.kind === "comment" ? current.id : undefined;
    },
    retry: (projectId = pair.projectId) =>
      actions.retrySceneReviewRefresh(projectId),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  send.mockRejectedValue(new TypeError("network response lost"));
  getProposal.mockResolvedValue(ok(draft));
});
afterEach(cleanup);

describe("scene Apply reconciliation proofs", () => {
  it("reserves one preflight across peers and does not redirect or dispatch a retired selection", async () => {
    const { selectPeer, selectFirst, confirm, selected } = fixture(true);
    const check =
      Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
    getProposal
      .mockReturnValueOnce(check.promise)
      .mockResolvedValue(ok({ ...draft, proposal_id: "shared" }));
    const first = confirm();
    expect(getProposal).toHaveBeenCalledOnce();
    await confirm();
    expect(getProposal).toHaveBeenCalledOnce();
    selectPeer();
    await confirm();
    expect(getProposal).toHaveBeenCalledOnce();
    expect(selected()).toBe("pin-b");
    selectFirst();
    check.resolve(ok({ ...draft, proposal_id: "shared" }));
    await first;
    expect(send).not.toHaveBeenCalled();
    expect(selected()).toBe("pin-a");
  });

  it.each([
    ["proposal revision", "old-first"],
    ["proposal revision", "successor-first"],
    ["viewport owner", "old-first"],
    ["viewport owner", "successor-first"],
  ])("retires an old preflight on a new %s (%s)", async (change, order) => {
    const {
      actions,
      selectPeer,
      confirm,
      publishShared,
      replaceViewport,
      notice,
    } = fixture(true);
    selectPeer(); // Use the selected peer, not the discovery representative.
    expect(publishShared(1)).toBe(true);
    const editorAccess = actions.getSceneReviewEditor(pair.projectId);
    const previous = { ...draft, revision: 1, proposal_id: "shared" };
    const revision = change === "proposal revision" ? 2 : 1;
    const current = { ...previous, revision };
    const oldGet =
      Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
    const newGet =
      Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
    getProposal
      .mockReturnValueOnce(oldGet.promise)
      .mockReturnValueOnce(newGet.promise)
      .mockResolvedValue(ok(current));
    readCanonical.mockRejectedValue(new Error("unavailable"));

    const oldAttempt = confirm();
    expect(getProposal).toHaveBeenCalledOnce();
    if (change === "viewport owner") replaceViewport();
    expect(publishShared(revision)).toBe(true);
    expect(actions.getSceneReviewEditor(pair.projectId)).toBe(editorAccess);

    const successor = confirm();
    expect(getProposal.mock.calls.map(([, id]) => id)).toEqual([
      "pin-b",
      "pin-b",
    ]);
    expect(send).not.toHaveBeenCalled();
    if (order === "old-first") {
      oldGet.resolve(ok(previous));
      await oldAttempt;
      expect(notice()).toBeUndefined();
    }

    // In the old-first case this also checks that stale cleanup did not
    // delete the successor's reservation while its GET is still held.
    await confirm();
    expect(getProposal).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    newGet.resolve(ok(current));
    await successor;
    if (order === "successor-first") {
      oldGet.resolve(ok(previous));
      await oldAttempt;
    }

    expect(send).toHaveBeenCalledExactlyOnceWith(
      pair.projectId,
      "pin-b",
      { proposal_id: "shared", revision },
      { headers: { "If-Match": pair.etag } },
    );
    expect(notice()).toBe("uncertain");

    // Replacing a viewport cannot retire a POST that may have committed.
    replaceViewport();
    expect(publishShared(revision)).toBe(true);
    await confirm();
    expect(getProposal).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("retries a lost selected-peer Apply through an authorized survivor, and verifies stable identity", async () => {
    const { selectPeer, confirm, selected, notice, retry, client } =
      fixture(true);
    const invalidations = vi.spyOn(client, "invalidateQueries");
    selectPeer();
    const scene = canonical(9, false);
    readCanonical.mockResolvedValue(scene);
    const exactReads: string[] = [];
    let remainingId = "other";
    getProposal.mockImplementation(async (_project, pinId) => {
      exactReads.push(pinId);
      if (exactReads.length === 1)
        return ok({ ...draft, proposal_id: "shared" });
      if (pinId === "pin-b") throw new ApiError("pin removed", 404);
      return ok({ ...applied, proposal_id: remainingId });
    });
    await confirm();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      pair.projectId,
      "pin-b",
      { proposal_id: "shared", revision: 42 },
      { headers: { "If-Match": '"7"' } },
    );
    expect(notice()).toBe("uncertain");
    expect(scene.publish).not.toHaveBeenCalled();
    remainingId = "shared";
    await retry();
    expect(exactReads).toEqual(["pin-b", "pin-b", "pin-a", "pin-b", "pin-a"]);
    expect(notice()).toBe("applied");
    expect(send).toHaveBeenCalledOnce();
    expect(scene.publish).toHaveBeenCalledOnce();
    expect(selected()).toBe("pin-b");
    const keys = invalidations.mock.calls.map(
      ([filter]) => filter?.queryKey?.[0],
    );
    for (const id of ["pin-a", "pin-b"])
      expect(keys).toContain(
        `/api/v1/projects/project/comment-pins/${id}/thread`,
      );
  });

  it("does not infer a survivor or receipt when an older API does not recognize its pin", async () => {
    const { confirm, retry, notice } = fixture();
    const scene = canonical(9, false);
    readCanonical.mockResolvedValue(scene);
    getProposal
      .mockResolvedValueOnce(ok(draft))
      .mockRejectedValue(new ApiError("unknown", 404));
    await confirm();
    await retry();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      pair.projectId,
      pin.id,
      { revision: 42 },
      { headers: { "If-Match": '"7"' } },
    );
    expect(getProposal.mock.calls.map(([, id]) => id)).toEqual([
      pin.id,
      pin.id,
      pin.id,
    ]);
    expect(scene.publish).not.toHaveBeenCalled();
    expect(notice()).toBe("uncertain");
  });

  it("does not certify an exact Apply receipt until the reviewed appearance matches", async () => {
    const appearance = {
      background: { light: "#d8c8b7" },
      vignette: { enabled: true },
    };
    const old = canonical(8, false);
    const confirmed = canonical(8, false, appearance);
    readCanonical.mockResolvedValueOnce(old).mockResolvedValueOnce(confirmed);
    getProposal
      .mockResolvedValueOnce(
        ok({
          ...draft,
          operations: [
            { op: "set_viewport_background", changes: appearance.background },
            { op: "set_viewport_vignette", changes: appearance.vignette },
          ],
        }),
      )
      .mockResolvedValue(ok(applied));
    const { confirm, retry, notice } = fixture(false, appearance);
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(old.publish).not.toHaveBeenCalled();
    await retry();
    expect(notice()).toBe("applied");
    expect(confirmed.publish).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });
  it("keeps the unchanged draft and scene pair fenced across GET-only refreshes", async () => {
    const scene = canonical(7);
    readCanonical.mockResolvedValue(scene);
    const { begin, confirm, notice, retry } = fixture();
    await confirm();
    await retry();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    expect(scene.publish).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not infer non-application from incomplete draft data", async () => {
    readCanonical.mockResolvedValue(canonical(8));
    getProposal
      .mockResolvedValueOnce(ok(draft))
      .mockResolvedValueOnce(
        ok({ ...draft, operations: undefined } as unknown as CommentSceneDiff),
      );
    const { begin, confirm, notice } = fixture();
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
  });

  it("uses a strictly newer draft revision when the scene itself has not changed", async () => {
    const scene = canonical(7);
    readCanonical.mockResolvedValue(scene);
    getProposal
      .mockResolvedValueOnce(ok(draft))
      .mockResolvedValueOnce(ok({ ...draft, revision: 43 }));
    const { begin, confirm, notice, retry } = fixture();
    await confirm();
    expect(notice()).toBe("not-applied");
    expect(scene.publish).toHaveBeenCalledOnce();
    await retry();
    expect(send).toHaveBeenCalledTimes(1);
    expect(readCanonical).toHaveBeenCalledTimes(1);
    expect(begin()).not.toBeNull();
  });

  it("reads the exact proposal after observing the advanced scene so a late receipt wins", async () => {
    const started = Promise.withResolvers<void>();
    const observation = Promise.withResolvers<ReturnType<typeof canonical>>();
    readCanonical.mockImplementationOnce(() => {
      started.resolve();
      return observation.promise;
    });
    const { confirm, notice } = fixture();
    const pending = confirm();
    await started.promise;
    const proposalReadsWhileCanonicalPending = getProposal.mock.calls.length;
    // Apply commits while the canonical read is pending. A proposal read already
    // taken during that wait would have seen the old draft, not this receipt.
    getProposal.mockResolvedValue(ok(applied));
    const scene = canonical(9, false);
    observation.resolve(scene);
    await pending;
    expect(proposalReadsWhileCanonicalPending).toBe(1); // Only pre-POST verification.
    expect(getProposal).toHaveBeenLastCalledWith(pair.projectId, pin.id, {
      signal: expect.any(AbortSignal),
    });
    expect(notice()).toBe("applied");
    expect(scene.publish).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits for consistent canonical publication before unblocking a proven non-application", async () => {
    const scene = canonical(8);
    scene.publish.mockRejectedValueOnce(
      new Error("Newer canonical revision observed"),
    );
    readCanonical
      .mockResolvedValueOnce(scene)
      .mockResolvedValueOnce(canonical(9));
    const { begin, confirm, notice, retry } = fixture();
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    await retry();
    expect(notice()).toBe("not-applied");
    expect(begin()).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps a late matching receipt fenced until canonical state catches up", async () => {
    const old = canonical(7);
    const current = canonical(8, false);
    readCanonical.mockResolvedValueOnce(old).mockResolvedValueOnce(current);
    getProposal.mockResolvedValue(ok(applied)).mockResolvedValueOnce(ok(draft));
    const { begin, confirm, notice, retry } = fixture();
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    expect(old.publish).not.toHaveBeenCalled();
    await retry();
    expect(notice()).toBe("applied");
    expect(current.publish).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not report success or non-application from a mismatched receipt", async () => {
    const scene = canonical(9, false);
    const differentReceipt = {
      ...receipt,
      reviewed_scene_revision: 8,
      applied_scene_revision: 9,
    };
    readCanonical.mockResolvedValue(scene);
    getProposal
      .mockResolvedValueOnce(ok(draft))
      .mockResolvedValueOnce(ok({ ...applied, receipt: differentReceipt }));
    const { begin, confirm, notice } = fixture();
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    expect(scene.publish).not.toHaveBeenCalled();
  });

  it("never turns an acknowledged Apply into a rejection on draft readback", async () => {
    send.mockResolvedValue(ok(receipt));
    readCanonical
      .mockResolvedValueOnce(canonical(8))
      .mockResolvedValueOnce(canonical(8, false));
    const { begin, client, confirm, notice, retry } = fixture();
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    client.setQueryData(editorSessionQueryKey, null);
    client.setQueryData(editorSessionQueryKey, { ...editor });
    getProposal.mockResolvedValue(ok(applied));
    await retry();
    expect(notice()).toBe("applied");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("only rereads the lost Apply after explicit retry by the same restored editor", async () => {
    const { begin, client, confirm, notice, retry } = fixture();
    const scene = canonical(8, false);
    readCanonical.mockResolvedValue(scene);
    getProposal
      .mockResolvedValueOnce(ok(draft))
      .mockImplementationOnce(async () => {
        client.setQueryData(editorSessionQueryKey, null);
        throw new ApiError("expired", 401);
      })
      .mockResolvedValue(ok(applied));

    await confirm();
    expect(notice()).toBeUndefined();
    await retry();
    expect(readCanonical).toHaveBeenCalledOnce();
    expect(getProposal).toHaveBeenCalledTimes(2);
    expect(scene.publish).not.toHaveBeenCalled();

    client.setQueryData(editorSessionQueryKey, { ...editor });
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    await confirm(); // A retained confirmation is not a new review.
    expect(readCanonical).toHaveBeenCalledOnce();
    expect(getProposal).toHaveBeenCalledTimes(2);

    await retry();
    expect(notice()).toBe("applied");
    expect(readCanonical).toHaveBeenCalledTimes(2);
    expect(getProposal).toHaveBeenCalledTimes(3);
    expect(scene.publish).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(1);
    expect(begin()).not.toBeNull();
  });

  it.each(["subject", "project"])(
    "does not inherit a prior attempt after switching %s",
    async (scope) => {
      const { actions, client, confirm, notice, retry } = fixture();
      readCanonical.mockRejectedValue(new Error("unavailable"));
      await confirm();
      expect(notice()).toBe("uncertain");
      const nextProject =
        scope === "project" ? "another-project" : pair.projectId;
      if (scope === "subject") {
        // The display name is not the authenticated subject.
        client.setQueryData(editorSessionQueryKey, {
          ...editor,
          user_id: "editor-b",
        });
      } else {
        actions.connectSceneReviewAuthority(nextProject, client);
        actions.connectSceneReview(nextProject, () => null);
      }
      expect(notice()).toBeUndefined();
      await retry();
      await retry(nextProject);
      await confirm();
      expect(readCanonical).toHaveBeenCalledOnce();
      expect(getProposal).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(notice()).toBeUndefined();
      expect(
        actions.beginSceneReview(nextProject, "mobile", pin),
      ).not.toBeNull();
    },
  );

  it.each(["canonical", "proposal"])(
    "discards a held %s from a retired recovery session",
    async (stage) => {
      const { client, confirm, notice, retry } = fixture();
      const scene = canonical(8, false);
      const started = Promise.withResolvers<AbortSignal>();
      const observation = Promise.withResolvers<typeof scene>();
      const proposal =
        Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
      readCanonical.mockRejectedValueOnce(new Error("unavailable"));
      await confirm();
      readCanonical.mockResolvedValue(scene);
      getProposal.mockResolvedValue(ok(applied));
      if (stage === "canonical") {
        readCanonical.mockImplementationOnce(
          (_client, _project, _pin, { signal }) => {
            started.resolve(signal!);
            return observation.promise;
          },
        );
      } else {
        getProposal.mockImplementationOnce((_project, _pin, options) => {
          started.resolve(options!.signal!);
          return proposal.promise;
        });
      }
      const reading = retry();
      const signal = await started.promise;
      client.setQueryData(editorSessionQueryKey, null);
      expect(signal.aborted).toBe(true);
      expect(notice()).toBeUndefined();
      const proposalsBeforeRestoration = getProposal.mock.calls.length;
      // Even restoring an equal subject before the promise resolves cannot
      // authorize this response. Only a separate, explicit retry can do so.
      if (stage === "proposal")
        client.setQueryData(editorSessionQueryKey, { ...editor });
      observation.resolve(scene);
      proposal.resolve(ok(applied));
      await reading;
      expect(getProposal).toHaveBeenCalledTimes(proposalsBeforeRestoration);
      if (stage === "canonical") {
        expect(notice()).toBeUndefined();
        client.setQueryData(editorSessionQueryKey, { ...editor });
      }
      expect(notice()).toBe("uncertain");
      expect(scene.publish).not.toHaveBeenCalled();

      await retry();
      expect(notice()).toBe("applied");
      expect(scene.publish).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("does not leave the next editor blocked by an unfinished read", async () => {
    const { begin, client, confirm, notice, retry } = fixture();
    const started = Promise.withResolvers<void>();
    const scene = canonical(8, false);
    const observation = Promise.withResolvers<typeof scene>();
    readCanonical.mockRejectedValueOnce(new Error("unavailable"));
    await confirm();
    readCanonical.mockImplementationOnce(() => {
      started.resolve();
      return observation.promise;
    });
    const reading = retry();
    await started.promise;
    client.setQueryData(editorSessionQueryKey, {
      ...editor,
      user_id: "editor-b",
    });
    expect(notice()).toBeUndefined();
    expect(begin()).not.toBeNull();
    observation.resolve(scene);
    await reading;
    expect(notice()).toBeUndefined();
    expect(getProposal).toHaveBeenCalledOnce();
    expect(scene.publish).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("cannot use a restored session to send a confirmation started before sign-out", async () => {
    const { client, confirm, notice } = fixture();
    const verify =
      Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
    getProposal.mockReturnValueOnce(verify.promise);
    const checking = confirm();
    expect(getProposal).toHaveBeenCalledOnce();
    client.setQueryData(editorSessionQueryKey, null);
    client.setQueryData(editorSessionQueryKey, { ...editor });
    verify.resolve(ok(draft));
    await checking;
    await confirm();
    expect(notice()).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(readCanonical).not.toHaveBeenCalled();
  });
});
