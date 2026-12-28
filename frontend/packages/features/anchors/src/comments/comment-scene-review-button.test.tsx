// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommentSceneReviewButton } from "./comment-scene-review-button";

const selection = { kind: "comment", id: "pin-a" } as const;
const presentation = { objects: [] };
const confirm = vi.fn();
let holding = false;
let state: "included" | "conflict" = "included";

vi.mock("@camera-path/actions", () => ({
  useEditorActions: () => ({
    subscribeSceneApplyChecks: () => () => {},
    isSceneApplyChecking: () => false,
  }),
}));
vi.mock("@camera-path/actions/use-comment-scene-review", () => ({
  useCommentSceneReview: () => ({ confirm }),
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => ({ cameraMode: "orbit" }),
  useEditorTool: () => ({ activeTool: null }),
  usePendingScenePreview: () => ({
    before: selection,
    presentation,
    status: new Map([
      [selection.id, { state, revision: 1, reason: "Model no longer exists." }],
    ]),
  }),
  usePlaybackState: () => ({ playing: false }),
  useSceneApplyHandoff: () => (holding ? { held: presentation } : null),
  useSceneReviewNotice: () => null,
}));

afterEach(() => {
  cleanup();
  confirm.mockClear();
  holding = false;
  state = "included";
});

it.each(["pending handoff", "disabled by the parent"])(
  "keeps Apply disabled with %s",
  (guard) => {
    holding = guard === "pending handoff";
    render(
      <CommentSceneReviewButton
        selection={selection}
        disabled={!holding}
        canApply
      />,
    );
    const apply = screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply changes",
    });
    expect(apply.disabled).toBe(true);
    apply.click();
    expect(confirm).not.toHaveBeenCalled();
  },
);

it("does not start preflight if capture starts before Apply can rerender", () => {
  confirm.mockResolvedValue(undefined);
  const mayDispatch = vi.fn(() => false);
  render(
    <CommentSceneReviewButton
      selection={selection}
      disabled={false}
      canApply
      captureApplyGuard={() => mayDispatch}
    />,
  );
  const apply = screen.getByRole<HTMLButtonElement>("button", {
    name: "Apply changes",
  });
  expect(apply.disabled).toBe(false);
  apply.click();
  expect(confirm).not.toHaveBeenCalled();
  expect(mayDispatch).toHaveBeenCalledOnce();
});

it("keeps conflict status but no Apply control in a public thread", () => {
  state = "conflict";
  render(
    <CommentSceneReviewButton
      selection={selection}
      disabled={false}
      canApply={false}
    />,
  );
  expect(screen.queryByRole("button", { name: "Apply changes" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(
    "Conflict: Model no longer exists.",
  );
  expect(confirm).not.toHaveBeenCalled();
});
