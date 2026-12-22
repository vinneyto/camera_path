// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommentSceneReviewButton } from "./comment-scene-review-button";

const selection = { kind: "comment", id: "pin-a" } as const;
const presentation = { objects: [] };
const confirm = vi.fn();

vi.mock("@camera-path/actions", () => ({ useEditorActions: () => ({}) }));
vi.mock("@camera-path/actions/use-comment-scene-review", () => ({
  useCommentSceneReview: () => ({ confirm }),
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => ({ cameraMode: "orbit" }),
  useEditorTool: () => ({ activeTool: null }),
  usePendingScenePreview: () => ({
    before: selection,
    presentation,
    status: new Map([[selection.id, { state: "included", revision: 1 }]]),
  }),
  usePlaybackState: () => ({ playing: false }),
  useSceneReviewNotice: () => null,
}));

afterEach(cleanup);

it("accepts one native activation even before React can disable Apply", async () => {
  const held = Promise.withResolvers<void>();
  confirm.mockReturnValue(held.promise);
  render(<CommentSceneReviewButton selection={selection} disabled={false} />);
  const apply = screen.getByRole<HTMLButtonElement>("button", {
    name: "Apply changes",
  });
  expect(confirm).not.toHaveBeenCalled();

  act(() => {
    apply.click();
    expect(apply.disabled).toBe(false); // The next activation is in the same turn.
    apply.click();
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith(presentation, selection);
  expect(apply.disabled).toBe(true);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();

  await act(async () => held.resolve());
  expect(apply.disabled).toBe(false);
});
