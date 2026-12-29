"use client";

import { createContext, type ReactNode } from "react";

/** Local display state shared by the timeline panel and its slotted toolbar. */
export const TimelinePanelDisclosure = createContext<{
  expanded: boolean;
  toggle: () => void;
  legacyTracks?: ReactNode;
} | null>(null);
