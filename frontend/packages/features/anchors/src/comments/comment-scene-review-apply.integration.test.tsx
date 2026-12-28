// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import {
  applyCommentSceneDiff,
  getCommentSceneDiff,
} from "@camera-path/api/client/generated/client";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
  useDesktopCommentSelection,
  useMobilePointSelection,
} from "@camera-path/store";
import type { CommentSceneDiff, SceneObject } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommentSceneReviewButton } from "./comment-scene-review-button";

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
const projectId = "project";
const etag = '"7"';
const proposalId = "shared";
const a = { kind: "comment", id: "pin-a" } as const;
const b = { kind: "comment", id: "pin-b" } as const;
const editor = { user_id: "editor-a", username: "editor@example.test" };
const draft = {
  proposal_id: proposalId,
  state: "draft",
  revision: 1,
  receipt: null,
  operations: [
    {
      op: "create_model",
      object_id: "272dd2d7-160d-4c3b-8edc-c934c2f0e2d0",
      data: { name: "One replacement", primitive: { type: "cube" } },
    },
  ],
} satisfies CommentSceneDiff;

function ok<T>(data: T) {
  return { status: 200 as const, data, headers: new Headers() };
}

function applyButton() {
  return screen.getByRole<HTMLButtonElement>("button", {
    name: "Apply changes",
  });
}

function fixture(layout: "desktop" | "mobile" | "peers") {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, editor);
  const disconnectAuthority = actions.connectSceneReviewAuthority(
    projectId,
    client,
  );
  const objects: SceneObject[] = [];
  const base = { etag, objects };
  const viewport = actions.connectSceneReview(projectId, () => base);
  const access = actions.getSceneReviewEditor(projectId)!;
  const open =
    layout === "desktop"
      ? actions.selectDesktopComment
      : actions.selectMobilePoint;
  function close(selection: typeof a | typeof b) {
    if (layout === "desktop") actions.closeDesktopComment(selection);
    else actions.closeMobilePoint(selection);
  }
  function publish(revision: number) {
    expect(
      actions.providePendingScenePreview(
        base,
        {
          scene_revision: 7,
          protected_object_ids: [],
          proposals: [
            { ...draft, revision, pin_id: a.id, pin_ids: [a.id, b.id] },
          ],
        },
        new Map(),
        access,
      ),
    ).toBe(true);
  }
  function Controls() {
    const desktop = useDesktopCommentSelection();
    const mobile = useMobilePointSelection();
    if (layout === "peers")
      return (
        <>
          {desktop?.kind === "comment" && (
            <CommentSceneReviewButton
              selection={desktop}
              disabled={false}
              canApply
            />
          )}
          {mobile?.kind === "comment" && (
            <CommentSceneReviewButton
              selection={mobile}
              disabled={false}
              canApply
            />
          )}
        </>
      );
    const selection = layout === "desktop" ? desktop : mobile;
    return selection?.kind === "comment" ? (
      <CommentSceneReviewButton
        selection={selection}
        disabled={false}
        canApply
      />
    ) : null;
  }
  const formSubmit = vi.fn((event) => event.preventDefault());
  if (layout === "peers") {
    actions.selectDesktopComment(a);
    actions.selectMobilePoint(b);
  } else open(a);
  publish(1);
  const mounted = render(
    <ResourceScopeProvider projectId={projectId}>
      <EditorStoreProvider store={store}>
        <QueryClientProvider client={client}>
          <EditorActionsProvider actions={actions}>
            <form onSubmit={formSubmit}>
              <Controls />
              <input aria-label="Comment" />
            </form>
          </EditorActionsProvider>
        </QueryClientProvider>
      </EditorStoreProvider>
    </ResourceScopeProvider>,
  );
  return {
    actions,
    close,
    open,
    publish,
    formSubmit,
    preview: () => store.getState().pendingScenePreview!,
    notice: () => store.getState().sceneReviewNotice,
    cleanup() {
      mounted.unmount();
      viewport.disconnect();
      disconnectAuthority();
      client.clear();
    },
  };
}

function prepareSuccess(
  revision: number,
  reviewedObjects: readonly SceneObject[],
) {
  const receipt = {
    revision,
    reviewed_scene_revision: 7,
    applied_scene_revision: 8,
  };
  const acknowledged =
    Promise.withResolvers<ReturnType<typeof ok<typeof receipt>>>();
  send.mockReturnValueOnce(acknowledged.promise);
  getProposal.mockResolvedValue(
    ok({
      ...draft,
      revision,
      state: "applied",
      operations: [],
      receipt,
    }),
  );
  const objects = [...reviewedObjects];
  const appearance = undefined;
  const publish = vi.fn(async () => ({ etag: '"8"', objects, appearance }));
  const canonical = {
    revision: 8,
    etag: '"8"',
    objects,
    pins: [],
    appearance,
    publish,
  };
  readCanonical.mockResolvedValue(canonical);
  return { acknowledge: () => acknowledged.resolve(ok(receipt)), publish };
}

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

it.each([
  ["desktop", "revision", "old-first"],
  ["desktop", "revision", "successor-first"],
  ["desktop", "presentation", "old-first"],
  ["desktop", "presentation", "successor-first"],
  ["mobile", "revision", "old-first"],
  ["mobile", "revision", "successor-first"],
  ["mobile", "presentation", "old-first"],
  ["mobile", "presentation", "successor-first"],
] as const)(
  "%s Apply retires a held preflight on new %s (%s)",
  async (layout, change, order) => {
    const h = fixture(layout);
    try {
      const presentationChange = change === "presentation";
      if (presentationChange)
        act(() => h.actions.setPendingScenePreviewSide(a, "before"));
      expect(h.preview().before).toBe(presentationChange ? a : null);
      const oldPresentation = h.preview().presentation;
      const old =
        Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
      const successor =
        Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
      getProposal
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(successor.promise);

      const originalButton = applyButton();
      originalButton.focus();
      expect(document.activeElement).toBe(originalButton);
      act(() => originalButton.click());
      expect(getProposal.mock.calls.map(([, id]) => id)).toEqual([a.id]);
      expect(originalButton.disabled).toBe(true);

      const revision = presentationChange ? 1 : 2;
      const selected = presentationChange ? b : a;
      if (presentationChange) {
        act(() => h.close(a));
        expect(
          screen.queryByRole("button", { name: "Apply changes" }),
        ).toBeNull();
        act(() => h.open(b));
      } else {
        act(() => h.publish(revision));
        expect(applyButton()).toBe(originalButton); // No remount to drop the old latch.
      }
      const preview = h.preview();
      expect(preview.presentation).not.toBe(oldPresentation);
      expect(preview.before).toBeNull();
      const reviewed = h.actions.getPendingReviewedPair(
        preview.presentation,
        selected,
      );
      expect(reviewed).toMatchObject({
        pinId: selected.id,
        proposalId,
        revision,
        etag,
      });
      const currentButton = applyButton();
      expect(currentButton.disabled).toBe(false);
      act(() => {
        currentButton.click();
        expect(currentButton.disabled).toBe(false);
        currentButton.click(); // Same turn, before React paints disabled.
      });
      expect(getProposal.mock.calls.map(([, id]) => id)).toEqual([
        a.id,
        selected.id,
      ]);
      expect(currentButton.disabled).toBe(true);

      const success = prepareSuccess(revision, reviewed!.objects);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      if (order === "old-first") {
        await act(async () => old.resolve(ok(draft)));
        expect(h.notice()).toBeNull();
        expect(currentButton.disabled).toBe(true);
        act(() => currentButton.click());
        expect(getProposal).toHaveBeenCalledTimes(2);
        expect(send).not.toHaveBeenCalled();
      }
      await act(async () => successor.resolve(ok({ ...draft, revision })));
      expect(send).toHaveBeenCalledExactlyOnceWith(
        projectId,
        selected.id,
        { proposal_id: proposalId, revision },
        { headers: { "If-Match": etag } },
      );
      expect(h.notice()?.kind).toBe("pending");
      if (order === "successor-first") {
        await act(async () => old.resolve(ok(draft)));
        expect(h.notice()?.kind).toBe("pending");
        expect(currentButton.disabled).toBe(true);
        act(() => currentButton.click());
        expect(send).toHaveBeenCalledOnce();
      }
      await act(async () => success.acknowledge());
      expect(h.notice()?.kind).toBe("applied");
      expect(success.publish).toHaveBeenCalledOnce();
      expect(getProposal.mock.calls.map(([, id]) => id)).toEqual([
        a.id,
        selected.id,
        selected.id,
      ]);
      expect(send).toHaveBeenCalledOnce();
      expect(h.formSubmit).not.toHaveBeenCalled();
    } finally {
      h.cleanup();
    }
  },
);

it("deduplicates simultaneous live peer buttons and releases a current GET error", async () => {
  const h = fixture("peers");
  try {
    const [first, second] = screen.getAllByRole<HTMLButtonElement>("button", {
      name: "Apply changes",
    });
    const held =
      Promise.withResolvers<ReturnType<typeof ok<CommentSceneDiff>>>();
    getProposal.mockReturnValueOnce(held.promise);
    const presentation = h.preview().presentation;
    expect(h.actions.getPendingReviewedPair(presentation, a)?.pinId).toBe(a.id);
    expect(h.actions.getPendingReviewedPair(presentation, b)?.pinId).toBe(b.id);
    act(() => {
      first.click();
      expect(second.disabled).toBe(false);
      second.click();
    });
    expect(getProposal.mock.calls.map(([, id]) => id)).toEqual([a.id]);
    expect([first.disabled, second.disabled]).toEqual([true, true]);
    await act(async () =>
      held.reject(new Error("Proposal temporarily unavailable")),
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "Proposal temporarily unavailable",
    );
    expect([first.disabled, second.disabled]).toEqual([false, false]);
    expect(send).not.toHaveBeenCalled();
    const reviewed = h.actions.getPendingReviewedPair(presentation, b)!;
    getProposal.mockResolvedValueOnce(ok(draft));
    const success = prepareSuccess(1, reviewed.objects);
    await act(async () => second.click());
    expect(h.notice()?.kind).toBe("pending");
    await act(async () => success.acknowledge());
    expect(h.notice()?.kind).toBe("applied");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      projectId,
      b.id,
      { proposal_id: proposalId, revision: 1 },
      { headers: { "If-Match": etag } },
    );
    expect(h.formSubmit).not.toHaveBeenCalled();
  } finally {
    h.cleanup();
  }
});
