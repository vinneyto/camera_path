"use client";
import { useState } from "react";
import { Slot } from "@camera-path/slots";

import { TimelinePanelDisclosure } from "@camera-path/ui-kit/timeline/timeline-panel-disclosure";

export function TrajectoryPanelSlot() {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="overflow-hidden rounded-lg border bg-background/90 shadow-lg backdrop-blur-md">
      <TimelinePanelDisclosure.Provider
        value={{
          expanded,
          toggle: () => setExpanded((open) => !open),
          legacyTracks: <Slot name="timeline.tracks" />,
        }}
      >
        <Slot name="timeline.controls" />
      </TimelinePanelDisclosure.Provider>
    </div>
  );
}
