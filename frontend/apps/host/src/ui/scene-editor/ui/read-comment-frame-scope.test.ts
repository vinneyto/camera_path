import {
  forgetProjectRevision,
  rememberAnnouncedProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { createEditorStore } from "@camera-path/store/editor-store";
import { afterEach, expect, it, vi } from "vitest";
import { readCommentFrameScope } from "./read-comment-frame-scope";
import { hasOrdinaryCommentSurface } from "./has-ordinary-comment-surface";
import { readOrdinaryCommentScope } from "./read-ordinary-comment-scope";

const project = "comment-pixels";
afterEach(() => forgetProjectRevision(project));

function mount() {
  rememberProjectRevision(project, 17);
  const store = createEditorStore();
  const selection = { kind: "comment", id: "pin" } as const;
  const presentation = { objects: [] };
  const preview = {
    etag: '"17"',
    before: null,
    rendered: false,
    presentation,
    status: new Map([
      [selection.id, { state: "included", revision: 3 } as const],
    ]),
  };
  store.setState({
    mobilePointSelection: selection,
    pendingScenePreview: preview,
    pendingSceneProposalPins: new Set([selection.id]),
  });
  const capture = new ViewportFrameCapture();
  const read = (owner?: object) => readCommentFrameScope(store, project, owner);
  capture.connect(() => {}, undefined, read);
  return { store, selection, presentation, preview, capture, read };
}

it("retains the exact composed presentation across frame-receipt updates, but not a side round trip", async () => {
  const { store, selection, presentation, preview, capture } = mount();
  const result = capture.request(new AbortController().signal, selection);
  const rejected = expect(result).rejects.toThrow(/comparison changed/i);
  const request = capture.readPixelRequest();
  expect(request?.comment?.presentation).toBe(presentation);
  store.setState({ pendingScenePreview: { ...preview, rendered: true } });
  expect(capture.readPixelRequest()).toBe(request);
  store.setState({
    pendingScenePreview: {
      ...preview,
      before: selection,
      presentation: { objects: [] },
    },
  });
  store.setState({ pendingScenePreview: preview });
  await rejected;
  expect(capture.readPixelRequest()).toBeUndefined();
  const controller = new AbortController();
  const next = capture.request(controller.signal, selection);
  const cancelled = expect(next).rejects.toThrow();
  expect(capture.readPixelRequest()).not.toBe(request);
  controller.abort();
  await cancelled;
});

it("refuses an older owner, a discovery gap and an announced revision before copying", async () => {
  const { store, selection, preview, capture, read } = mount();
  expect(read({ ...selection })).toBeUndefined();
  store.setState({ pendingScenePreview: null });
  await expect(
    capture.request(new AbortController().signal, selection),
  ).rejects.toThrow(/not ready/i);
  store.setState({ pendingScenePreview: preview });
  const pending = capture.request(new AbortController().signal, selection);
  const rejected = expect(pending).rejects.toThrow(/comparison changed/i);
  rememberAnnouncedProjectRevision(project, 18);
  const copy = vi.fn();
  capture.accept(copy);
  await rejected;
  expect(copy).not.toHaveBeenCalled();
  expect(read(selection)).toBeUndefined();
});

it("leaves explicitly canonical requests independent of the current comment presentation", async () => {
  const { store, capture } = mount();
  const controller = new AbortController();
  const result = capture.requestPresentedPixels(controller.signal);
  const cancelled = expect(result).rejects.toThrow();
  const request = capture.readPixelRequest();
  expect(request?.requiresPresentation).toBe(true);
  expect(request?.comment).toBeUndefined();
  store.setState({ mobilePointSelection: null, pendingScenePreview: null });
  expect(capture.readPixelRequest()).toBe(request);
  controller.abort();
  await cancelled;
});

it("does not switch capture modes or queue a newer side when freezing mobile comparison emits a synchronous control event", async () => {
  const { store, selection, preview, capture, read } = mount();
  const invalidate = vi.fn();
  capture.connect(invalidate, undefined, read, (owner) =>
    readOrdinaryCommentScope(store, owner),
  );
  const stop = vi.fn(() => {
    store.setState({
      pendingScenePreview: {
        ...preview,
        before: selection,
        presentation: { objects: [] },
      },
    });
  });
  await expect(
    capture.request(new AbortController().signal, selection, stop),
  ).rejects.toThrow(/comparison changed/i);
  expect(stop).toHaveBeenCalledOnce();
  expect(invalidate).not.toHaveBeenCalled();
  expect(capture.readPixelRequest()).toBeUndefined();
});

it("retains pixels for a mobile Camera View contact during Play, but not in Orbit or on a held After", () => {
  const store = createEditorStore();
  const start = store.getState();
  expect(start.mobilePointSelection).toBeNull();
  expect(hasOrdinaryCommentSurface(start, true)).toBe(true);
  expect(
    hasOrdinaryCommentSurface(
      { ...start, playback: { ...start.playback, playing: true } },
      true,
    ),
  ).toBe(false);
  const cameraView = {
    ...start,
    camera: { cameraMode: "trajectory" as const },
    playback: { ...start.playback, playing: true },
  };
  expect(hasOrdinaryCommentSurface(cameraView, true)).toBe(true);
  expect(
    hasOrdinaryCommentSurface(
      { ...cameraView, heldCommentAfter: { objects: [] } },
      true,
    ),
  ).toBe(false);
  const placing = {
    ...start,
    tool: { ...start.tool, activeTool: "comment" as const },
  };
  expect(hasOrdinaryCommentSurface(placing, true)).toBe(false);
  expect(hasOrdinaryCommentSurface(placing, false)).toBe(true);
});

it("retires an unrelated ordinary photo and its saved guard in the same store turn as a display-only After", async () => {
  const { store, presentation, capture, read } = mount();
  const unrelated = { kind: "comment", id: "unrelated" } as const;
  store.setState({ mobilePointSelection: unrelated });
  const invalidate = vi.fn();
  capture.connect(invalidate, undefined, read, (owner) =>
    readOrdinaryCommentScope(store, owner),
  );
  const photos = vi
    .fn()
    .mockReturnValueOnce({ pixels: "old" })
    .mockReturnValueOnce({ pixels: "new" });
  const retain = () => hasOrdinaryCommentSurface(store.getState(), false);
  const forget = store.subscribe(() => {
    if (!retain()) capture.recordDisplayed();
  });
  const signal = new AbortController().signal;
  try {
    capture.recordDisplayed(photos);
    const oldScope = readOrdinaryCommentScope(store, unrelated);
    expect(oldScope).toBeTypeOf("function");
    const ordinary = capture.request(signal, unrelated);
    expect(photos).toHaveBeenCalledOnce(); // WYSIWYG before any await or draw
    await expect(ordinary).resolves.toEqual({ pixels: "old" });

    store.setState({
      pendingScenePreview: null,
      heldCommentAfter: presentation,
    });
    const sameTurn = capture.request(signal, unrelated);
    expect(oldScope && oldScope()).toBe(false);
    expect(retain()).toBe(false);
    await expect(sameTurn).rejects.toThrow(/not ready/i);
    store.setState({ heldCommentAfter: null });
    await expect(capture.request(signal, unrelated)).rejects.toThrow(
      /not ready/i,
    );
    capture.recordDisplayed(photos);
    await expect(capture.request(signal, unrelated)).resolves.toEqual({
      pixels: "new",
    });
    expect(invalidate).not.toHaveBeenCalled();
  } finally {
    forget();
  }
});
