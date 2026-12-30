import { expect, it, vi } from "vitest";
import type { CommentSceneView } from "@camera-path/types/api";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import { ViewportFrameCapture } from "./viewport-frame-capture";

const view = { raster_width: 8, raster_height: 4 } as CommentSceneView;
const pixels = {} as HTMLCanvasElement;
const copy = () =>
  ({ pixels }) as ReturnType<Parameters<ViewportFrameCapture["accept"]>[0]>;

it("uses only an exact admitted explicit side and never substitutes it for canonical capture", async () => {
  const capture = new ViewportFrameCapture();
  const invalidate = vi.fn();
  const before = { objects: [] } satisfies ScenePresentation;
  const after = { objects: [] } satisfies ScenePresentation;
  let side: ScenePresentation | undefined = before;
  let current = true;
  const stop = vi.fn();
  const signal = new AbortController().signal;
  capture.connect(
    invalidate,
    undefined,
    () => ({
      presentation: side,
      isCurrent: () => current,
      subscribe: () => () => {},
    }),
    () => false,
    () => true,
  );

  await expect(capture.request(signal, {}, stop)).rejects.toThrow(
    /not admitted/,
  );
  capture.recordView(view);
  capture.recordAdmittedCopy(
    capture.readFrame(),
    copy,
    (presentation) => presentation === before,
  );
  await expect(capture.request(signal, {}, stop)).resolves.toEqual({ pixels });
  side = after;
  await expect(capture.request(signal, {}, stop)).rejects.toThrow(
    /not admitted/,
  );
  side = undefined;
  await expect(capture.request(signal, {}, stop)).rejects.toThrow(
    /not admitted/,
  );
  side = before;
  current = false;
  await expect(capture.request(signal, {}, stop)).rejects.toThrow(
    /not admitted/,
  );
  current = true;
  await expect(capture.requestPresentedPixels(signal)).rejects.toThrow(
    /canonical capture/i,
  );
  capture.retireSession();
  await expect(capture.request(signal, {}, stop)).rejects.toThrow(
    /not admitted/,
  );
  expect(stop).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
  expect(capture.readPixelRequest()).toBeUndefined();
});

it("keeps ordinary copies independent of timeline readiness and restores the original queued capture when source-off", async () => {
  const capture = new ViewportFrameCapture();
  const invalidate = vi.fn();
  const signal = new AbortController().signal;
  const side = { objects: [] } satisfies ScenePresentation;
  let timeline = false;
  let ordinary = false;
  capture.connect(
    invalidate,
    undefined,
    () => ({
      presentation: side,
      isCurrent: () => true,
      subscribe: () => () => {},
    }),
    () => (ordinary ? () => true : false),
    () => timeline,
  );

  const crossed = capture.requestPresentedPixels(signal);
  expect(capture.readPixelRequest()?.requiresPresentation).toBe(true);
  expect(invalidate).toHaveBeenCalledTimes(1);
  timeline = true;
  const rejection = expect(crossed).rejects.toThrow();
  expect(capture.rejectUnsafeTimelineRequest()).toBe(true);
  await rejection;
  ordinary = true;
  capture.recordDisplayed(copy);
  await expect(capture.request(signal, {})).resolves.toEqual({ pixels });
  expect(invalidate).toHaveBeenCalledTimes(1);

  timeline = false;
  ordinary = false;
  const canonical = capture.requestPresentedPixels(signal);
  expect(capture.readPixelRequest()).toEqual(
    expect.objectContaining({ requiresPresentation: true }),
  );
  capture.recordView(view);
  capture.accept(copy);
  await expect(canonical).resolves.toMatchObject({
    frame: { sceneView: view },
    pixels,
  });
  const stop = vi.fn();
  const explicit = capture.request(signal, {}, stop);
  expect(stop).toHaveBeenCalledOnce();
  expect(capture.readPixelRequest()?.comment?.presentation).toBe(side);
  capture.accept(copy);
  await expect(explicit).resolves.toEqual({ pixels });
});

it("keeps the placement raster across both a reframe and a same-time redraw", () => {
  const capture = new ViewportFrameCapture();
  const selection = {};
  const original = copy();
  const later = { ...original, pixels: {} as HTMLCanvasElement };
  const invalidate = vi.fn();
  capture.connect(invalidate, undefined, undefined, (active) =>
    active === selection ? () => true : undefined,
  );
  capture.recordView(view, 12.3);
  capture.recordDisplayed(() => original);
  const placement = capture.createCommentPlacementFrame()!;
  const missed = capture.createCommentPlacementFrame()!;
  capture.retainCommentPlacement(placement);

  capture.recordView(view, 12.3);
  capture.recordDisplayed(() => later);
  capture.retainCommentPlacement(missed);
  expect(capture.readCommentPlacementPhoto(placement, selection)).toBe(
    original,
  );
  expect(() => capture.readCommentPlacementPhoto(missed, selection)).toThrow();

  capture.recordView({ ...view, view_matrix: [0, 1] }, 12.3);
  capture.recordDisplayed(() => later);
  expect(capture.readCommentPlacementPhoto(placement, selection)).toBe(
    original,
  );
  expect(() => capture.readCommentPlacementPhoto(placement, {})).toThrow();
  expect(invalidate).not.toHaveBeenCalled();
  capture.retireSession();
  expect(() =>
    capture.readCommentPlacementPhoto(placement, selection),
  ).toThrow();
});
