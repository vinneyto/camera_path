"use client";

import { useLayoutEffect, useRef, useState } from "react";

declare global {
  interface Window {
    setProjectRecordingMode?: (enabled: boolean) => void;
  }
}

/** The mounted workspace owns the recording switch and its local state. */
export function useProjectRecording(available: boolean) {
  const viewport = useRef<HTMLElement>(null);
  const [recording, setRecording] = useState(false);
  useLayoutEffect(() => {
    if (!available) return;
    const setMode = (enabled: boolean) => {
      if (window.setProjectRecordingMode !== setMode)
        throw new Error("This recording viewport is no longer active.");
      if (typeof enabled !== "boolean")
        throw new TypeError("Recording mode requires a boolean.");
      if (
        enabled &&
        !viewport.current?.querySelector("[data-scene-input-surface] canvas")
      )
        throw new Error(
          "The project viewport is unavailable or still loading.",
        );
      setRecording(enabled);
    };
    window.setProjectRecordingMode = setMode;
    return () => {
      if (window.setProjectRecordingMode === setMode)
        delete window.setProjectRecordingMode;
    };
  }, [available]);
  return { recording: available && recording, viewport };
}
