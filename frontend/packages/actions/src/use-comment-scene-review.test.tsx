// @vitest-environment happy-dom
import {
  applyCommentSceneDiff,
  getCommentSceneDiff,
} from "@camera-path/api/client/generated/client";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import { createEditorStore, ResourceScopeProvider } from "@camera-path/store";
import type { CommentSceneDiff, SceneObject } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorActionsProvider } from "./actions-provider";
import { createEditorActions } from "./create-editor-actions";
import { useCommentSceneReview } from "./use-comment-scene-review";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
vi.mock("@camera-path/api/client/generated/client");
vi.mock("@camera-path/api/resources/read-scene-review-canonical");

const getProposal = vi.mocked(getCommentSceneDiff);
const send = vi.mocked(applyCommentSceneDiff);
const readCanonical = vi.mocked(readSceneReviewCanonical);
const pin = { kind: "comment", id: "pin-a" } as const;
const pair = { projectId: "project", etag: '"7"', revision: 42 };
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

function canonical(revision: number, pinVisible = true) {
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
    publish: vi.fn(async () => ({ etag, objects })),
  };
}

function fixture() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, { editor: true });
  const objects: SceneObject[] = [];
  const base = { etag: pair.etag, objects };
  actions.connectSceneReview(pair.projectId, () => base);
  actions.selectMobilePoint(pin);
  const begin = () => actions.beginSceneReview(pair.projectId, "mobile", pin);
  actions.provideSceneReview(begin()!, base, objects, pair.revision);
  const after = store.getState().sceneReview!.after!;
  actions.recordSceneReviewFrame(after);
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
    notice: () => store.getState().sceneReviewNotice?.kind,
    confirm: () => result.current.confirm(after),
    retry: actions.retrySceneReviewRefresh,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  send.mockRejectedValue(new TypeError("network response lost"));
  getProposal.mockResolvedValue(ok(draft));
});
afterEach(cleanup);

describe("scene Apply reconciliation proofs", () => {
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
    expect(notice()).toBe("rejected");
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
      signal: undefined,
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
    expect(notice()).toBe("rejected");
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
    const { begin, confirm, notice, retry } = fixture();
    await confirm();
    expect(notice()).toBe("uncertain");
    expect(begin()).toBeNull();
    getProposal.mockResolvedValue(ok(applied));
    await retry();
    expect(notice()).toBe("applied");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
