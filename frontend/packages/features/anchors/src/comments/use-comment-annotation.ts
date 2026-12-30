"use client";

import { encodeSceneAnnotation } from "@camera-path/scene-runtime/viewport/encode-scene-annotation";
import type { CommentPlacementFrame } from "@camera-path/types/editor-state";
import type { CapturedSceneFrame } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type {
  CommentAnnotationCreate,
  CommentStroke,
} from "@camera-path/types/api";
import { useLayoutEffect, useRef, useState } from "react";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";

interface StrokeHistory {
  strokes: CommentStroke[];
  undone: CommentStroke[];
  draft?: CommentStroke;
}

export type CommentScreenshotDraft = {
  frame: CapturedSceneFrame;
  history: StrokeHistory;
};

const emptyHistory: StrokeHistory = { strokes: [], undone: [] };

function remainingPoints(strokes: CommentStroke[]) {
  return (
    8192 - strokes.reduce((count, stroke) => count + stroke.points.length, 0)
  );
}

function canStartStroke({ draft, strokes }: StrokeHistory) {
  return !draft && strokes.length < 128 && remainingPoints(strokes) > 0;
}

export function useCommentAnnotation(selection: object, onEdit: () => void) {
  const { frameCapture, closeMenu } = useViewportServices();
  const allowed = useSceneWriteGuard();
  const [frame, setFrame] = useState<CapturedSceneFrame>();
  const [history, setRenderedHistory] = useState(emptyHistory);
  const liveHistory = useRef(emptyHistory);
  const { strokes, undone, draft } = history;
  const [capturing, setCapturing] = useState(false);
  const [error, setAnnotationError] = useState<string>();
  const request = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const prepared = useRef<{ data: CommentAnnotationCreate; revision: number }>(
    undefined,
  );
  // Apply preflight may outlive capture and drawing. Reopening Apply must
  // issue a new guard, not revive the click that preceded the screenshot.
  const applyEpoch = useRef<symbol | null>(Symbol());
  useLayoutEffect(() => () => request.current?.abort(), []);
  useOnSceneWriteRetirement(cancel);

  function edit() {
    revision.current++;
    onEdit();
  }

  function captureApplyGuard() {
    const epoch = applyEpoch.current;
    return () => epoch !== null && applyEpoch.current === epoch;
  }

  function setError(message: string | undefined) {
    if (message) applyEpoch.current = null;
    setAnnotationError(message);
  }

  function setHistory(
    update: StrokeHistory | ((previous: StrokeHistory) => StrokeHistory),
  ) {
    // Pointer events can finish and start strokes before React renders again.
    const previous = liveHistory.current;
    const next = typeof update === "function" ? update(previous) : update;
    if (next === previous) return;
    liveHistory.current = next;
    setRenderedHistory(next);
  }

  function startStroke(point: [number, number], width: number) {
    if (!canStartStroke(liveHistory.current)) return false;
    edit();
    setHistory((previous) => ({
      ...previous,
      draft: {
        color: "#ff3e86",
        width_css_px: 4,
        points: [point],
        width_factors: [width],
      },
    }));
    return true;
  }

  function extendStroke(
    point: [number, number],
    width: number,
    {
      penPressureSample,
      pressurePrefixWidth,
    }: {
      penPressureSample: boolean;
      pressurePrefixWidth?: number;
    },
  ) {
    setHistory((previous) => {
      const current = previous.draft;
      const last = current?.points.at(-1);
      if (!current || !last || !current.width_factors) return previous;
      const samePoint = last[0] === point[0] && last[1] === point[1];
      const replace =
        samePoint &&
        penPressureSample &&
        (pressurePrefixWidth ?? current.width_factors.at(-1)) !== width;
      const append =
        !samePoint &&
        current.points.length <
          Math.min(2048, remainingPoints(previous.strokes));
      if (!append && !replace && pressurePrefixWidth === undefined)
        return previous;
      const widths =
        pressurePrefixWidth === undefined
          ? current.width_factors
          : current.width_factors.map(() => pressurePrefixWidth);
      return {
        ...previous,
        draft: {
          ...current,
          points: append ? [...current.points, point] : current.points,
          width_factors: replace
            ? [...widths.slice(0, -1), width]
            : append
              ? [...widths, width]
              : widths,
        },
      };
    });
  }

  function finishStroke() {
    // Sampled points update only the preview; release adds one history entry.
    setHistory((previous) =>
      previous.draft
        ? { strokes: [...previous.strokes, previous.draft], undone: [] }
        : previous,
    );
  }

  function undo() {
    edit();
    setHistory((previous) => {
      const latest = previous.strokes.at(-1);
      return !previous.draft && latest
        ? {
            strokes: previous.strokes.slice(0, -1),
            undone: [...previous.undone, latest],
          }
        : previous;
    });
  }

  function redo() {
    edit();
    setHistory((previous) => {
      const next = previous.undone.at(-1);
      return !previous.draft && next
        ? {
            strokes: [...previous.strokes, next],
            undone: previous.undone.slice(0, -1),
          }
        : previous;
    });
  }

  async function start(beforeComparison?: () => void) {
    if (!allowed() || frame || request.current) return;
    applyEpoch.current = null;
    edit();
    const controller = new AbortController();
    request.current = controller;
    setCapturing(true);
    setError(undefined);
    closeMenu();
    try {
      const placementFrame =
        "placementFrame" in selection
          ? (selection.placementFrame as CommentPlacementFrame | undefined)
          : undefined;
      const capture = placementFrame
        ? frameCapture.readCommentPlacementPhoto(placementFrame, selection)
        : await frameCapture.request(
            controller.signal,
            selection,
            beforeComparison,
          );
      if (!controller.signal.aborted && allowed()) setFrame(capture);
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(
          error instanceof Error
            ? error.message
            : "Could not capture the scene frame.",
        );
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setCapturing(false);
      }
    }
  }

  function cancel() {
    if (frame || request.current) edit();
    request.current?.abort();
    request.current = null;
    prepared.current = undefined;
    applyEpoch.current ??= Symbol();
    setCapturing(false);
    setFrame(undefined);
    setHistory(emptyHistory);
    setError(undefined);
  }

  function encode() {
    if (!allowed() || !frame) return undefined;
    if (
      prepared.current?.data.strokes !== strokes ||
      prepared.current.revision !== revision.current
    ) {
      prepared.current = {
        data: encodeSceneAnnotation(frame, strokes),
        revision: revision.current,
      };
    }
    return prepared.current.data;
  }

  return {
    frame,
    snapshot: frame ? { frame, history } : undefined,
    restore(snapshot?: CommentScreenshotDraft) {
      prepared.current = undefined;
      setFrame(snapshot?.frame);
      setHistory(snapshot?.history ?? emptyHistory);
      setError(undefined);
    },
    forgetSubmitted(saved?: CommentAnnotationCreate) {
      if (
        saved &&
        prepared.current?.data === saved &&
        prepared.current.revision === revision.current
      ) {
        cancel();
        return false;
      }
      return Boolean(frame || capturing);
    },
    strokes,
    draft,
    canStartStroke: canStartStroke(history),
    startStroke,
    extendStroke,
    finishStroke,
    canUndo: !draft && strokes.length > 0,
    canRedo: !draft && undone.length > 0,
    undo,
    redo,
    capturing,
    captureApplyGuard,
    error,
    setError,
    start,
    cancel,
    encode,
  };
}
