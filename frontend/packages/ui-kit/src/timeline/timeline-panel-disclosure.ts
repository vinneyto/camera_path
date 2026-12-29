"use client";

import { createContext } from "react";

/** Local display state shared by the timeline panel and its slotted toolbar. */
export const TimelinePanelDisclosure = createContext<{
  expanded: boolean;
  toggle: () => void;
} | null>(null);
