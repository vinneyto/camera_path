"use client";

import { encodeSceneAnnotation } from "@camera-path/scene-runtime/viewport/encode-scene-annotation";
import type { CapturedSceneFrame } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type {
  CommentAnnotationCreate,
  CommentStroke,
} from "@camera-path/types/api";
import { useLayoutEffect, useRef, useState } from "react";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";

export function useCommentAnnotation() {
  const { frameCapture, closeMenu } = useViewportServices();
  const allowed = useSceneWriteGuard();
  const [frame, setFrame] = useState<CapturedSceneFrame>();
  const [strokes, setStrokes] = useState<CommentStroke[]>([]);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string>();
  const request = useRef<AbortController | null>(null);
  const prepared = useRef<CommentAnnotationCreate | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useOnSceneWriteRetirement(cancel);

  async function start() {
    if (!allowed() || frame || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setCapturing(true);
    setError(undefined);
    closeMenu();
    try {
      const capture = await frameCapture.request(controller.signal);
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
    request.current?.abort();
    request.current = null;
    prepared.current = undefined;
    setCapturing(false);
    setFrame(undefined);
    setStrokes([]);
    setError(undefined);
  }

  function encode() {
    if (!allowed() || !frame) return undefined;
    if (prepared.current?.strokes !== strokes) {
      prepared.current = encodeSceneAnnotation(frame, strokes);
    }
    return prepared.current;
  }

  return {
    frame,
    strokes,
    setStrokes,
    capturing,
    error,
    setError,
    start,
    cancel,
    encode,
  };
}
