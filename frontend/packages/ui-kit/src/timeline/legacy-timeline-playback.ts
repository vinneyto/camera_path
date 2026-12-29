"use client";

import { createContext } from "react";

/** Projects route-relative descriptors only inside the playback rail stack. */
export const LegacyTimelinePlayback = createContext<{
  className: string;
  width: number;
  secondsAtProgress: (progress: number) => number | null;
  position: (seconds: number) => number;
  onSeek: (seconds: number) => void;
} | null>(null);
