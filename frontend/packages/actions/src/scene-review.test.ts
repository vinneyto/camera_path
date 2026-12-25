import { createEditorStore } from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { describe, expect, it } from "vitest";
import { createEditorActions } from "./create-editor-actions";

function fixture() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const selection = { kind: "comment", id: "pin-a" } as const;
  const objects: SceneObject[] = [];
  let base = { objects, etag: '"7"' };
  const viewport = actions.connectSceneReview("p", () => base);
  actions.selectMobilePoint(selection);
  const begin = () => actions.beginSceneReview("p", "mobile", selection)!;
  return {
    store,
    actions,
    selection,
    viewport,
    begin,
    base,
    setBase: (etag: string) => {
      base = { objects, etag };
    },
  };
}

describe("viewport scene review", () => {
  it("retains the exact version and review token on only its painted presentation", () => {
    const { actions, selection, store, base, viewport } = fixture();
    const intent = actions.beginSceneReview("p", "mobile", selection, "older")!;
    expect(
      actions.provideSceneReview(intent, base, [], 1, "older-review-token"),
    ).toBe(true);
    const after = store.getState().sceneReview!.after!;
    expect(actions.getReviewedProposalVersion(after)).toBeNull();
    actions.recordSceneReviewFrame(after, true);
    expect(actions.getReviewedScenePair(after)).toBeNull();
    expect(actions.getReviewedProposalVersion(after)).toMatchObject({
      versionId: "older",
      reviewToken: "older-review-token",
      pinId: "pin-a",
    });
    actions.selectMobilePoint({ kind: "comment", id: "second" });
    actions.selectMobilePoint(selection);
    expect(actions.getReviewedProposalVersion(after)).toBeNull();
    const newer = actions.beginSceneReview("p", "mobile", selection, "newer")!;
    expect(
      actions.provideSceneReview(newer, base, [], 2, "newer-review-token"),
    ).toBe(true);
    actions.recordSceneReviewFrame(store.getState().sceneReview!.after!, true);
    expect(actions.getReviewedProposalVersion(after)).toBeNull();
    viewport.disconnect();
    expect(newer.signal.aborted).toBe(true);
  });
  it("fences before the caller starts I/O, and same-turn cancel retires queued work", () => {
    const { store, actions, begin, selection } = fixture();
    actions.changeChatMessage("keep typing");
    const original = store.getState().sceneWriteEpoch;
    const job = begin();
    expect(store.getState().sceneReview?.intent).toBe(job);
    expect(store.getState().sceneWriteEpoch).not.toBe(original);
    actions.setActiveTool("cloud");
    expect(store.getState().mobilePointSelection).toBe(selection);
    actions.endSceneReview(job);
    expect(job.signal.aborted).toBe(true);
    expect(store.getState().sceneWriteEpoch).not.toBe(original);
    expect(store.getState().sceneReview).toBeNull();
    expect(store.getState().chatComposer.message).toBe("keep typing");
    expect(store.getState().mobilePointSelection).toBe(selection);
  });

  it("binds to the exact saved selection, project and renderer/session lifetime", () => {
    const { actions, selection, viewport, begin, store, base } = fixture();
    expect(actions.beginSceneReview("other", "mobile", selection)).toBeNull();
    expect(
      actions.beginSceneReview("p", "mobile", { ...selection }),
    ).toBeNull();
    expect(actions.beginSceneReview("p", "desktop", selection)).toBeNull();
    const first = begin();
    actions.selectMobilePoint({ kind: "comment", id: "b" });
    actions.selectMobilePoint(selection);
    const second = begin();
    expect(first.signal.aborted).toBe(true);
    expect(actions.provideSceneReview(first, base, [])).toBe(false);
    actions.endSceneReview(first);
    expect(store.getState().sceneReview?.intent).toBe(second);
    viewport.disconnect();
    expect(second.signal.aborted).toBe(true);
    expect(actions.beginSceneReview("p", "mobile", selection)).toBeNull();
  });

  it("rejects stale inputs and frames, including After → Before → After", () => {
    const { actions, begin, store, base, setBase, viewport } = fixture();
    const job = begin();
    expect(actions.provideSceneReview(job, base, [])).toBe(true);
    const after = store.getState().sceneReview!.after!;
    actions.setSceneReviewSide(job, "before");
    actions.recordSceneReviewFrame(after);
    expect(store.getState().sceneReview?.rendered).toBe(false);
    actions.setSceneReviewSide(job, "after");
    actions.recordSceneReviewFrame(after);
    expect(store.getState().sceneReview?.rendered).toBe(false);
    actions.recordSceneReviewFrame(store.getState().sceneReview!.after!);
    expect(store.getState().sceneReview?.rendered).toBe(true);
    setBase('"8"');
    viewport.checkCanonical();
    expect(job.signal.aborted).toBe(true);
    expect(store.getState().sceneReview).toBeNull();
    expect(actions.provideSceneReview(begin(), base, [])).toBe(false);
    expect(base.objects).toEqual([]);
  });

  it("needs a frame after assets are ready and retires a confirmation when the side changes", () => {
    const { actions, begin, store, base } = fixture();
    const job = begin();
    expect(actions.provideSceneReview(job, base, [], 52)).toBe(true);
    const after = store.getState().sceneReview!.after!;
    actions.recordSceneReviewFrame(after, false);
    expect(actions.getReviewedScenePair(after)).toBeNull();
    actions.recordSceneReviewFrame(after, true);
    expect(actions.getReviewedScenePair(after)).toMatchObject({
      revision: 52,
      etag: '"7"',
      pinId: "pin-a",
    });
    actions.invalidateSceneReviewFrame(after);
    expect(actions.getReviewedScenePair(after)).toBeNull();
    actions.recordSceneReviewFrame(after, true);
    actions.setSceneReviewSide(job, "before");
    actions.setSceneReviewSide(job, "after");
    expect(actions.getReviewedScenePair(after)).toBeNull();
  });
});
