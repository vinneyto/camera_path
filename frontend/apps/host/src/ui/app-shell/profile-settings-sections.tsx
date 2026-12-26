"use client";

import { Slot, type SlotName } from "@camera-path/slots";
import { Button } from "@camera-path/ui-kit";
import { useId, useState, useSyncExternalStore } from "react";

const sections = [
  { label: "Profile", slot: "profile.account" },
  { label: "Appearance", slot: "settings.appearance" },
  { label: "Graphics", slot: "settings.graphics" },
  { label: "Editor", slot: "settings.editor" },
] as const satisfies readonly { label: string; slot: SlotName }[];

const wideLayout = {
  query: "(min-width: 40rem)", // Tailwind's sm breakpoint.
  subscribe(notify: () => void) {
    const media = window.matchMedia(wideLayout.query);
    media.addEventListener("change", notify);
    return () => media.removeEventListener("change", notify);
  },
  getSnapshot: () => window.matchMedia(wideLayout.query).matches,
  getServerSnapshot: () => false,
};

export function ProfileSettingsSections() {
  const id = useId();
  const [active, setActive] = useState(0);
  const wide = useSyncExternalStore(
    wideLayout.subscribe,
    wideLayout.getSnapshot,
    wideLayout.getServerSnapshot,
  );
  const tabId = (index: number) => `${id}-tab-${index}`;
  const panelId = (index: number) => `${id}-panel-${index}`;

  return (
    <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] sm:grid-cols-[9rem_minmax(0,1fr)] sm:grid-rows-1">
      <div
        aria-label="Settings sections"
        aria-orientation={wide ? "vertical" : "horizontal"}
        role="tablist"
        className="flex gap-1 border-b p-1 pb-3 sm:flex-col sm:overflow-y-auto sm:overscroll-y-contain sm:scroll-py-1 sm:border-r sm:border-b-0 sm:pr-4 sm:pb-1"
      >
        {sections.map(({ label }, index) => (
          <Button
            key={label}
            id={tabId(index)}
            type="button"
            variant="ghost"
            role="tab"
            aria-controls={panelId(index)}
            aria-selected={active === index}
            tabIndex={active === index ? 0 : -1}
            className="h-10 min-w-0 flex-auto px-1 text-muted-foreground hover:bg-accent/50 aria-selected:bg-accent aria-selected:font-semibold aria-selected:text-accent-foreground aria-selected:hover:bg-accent motion-reduce:transition-none sm:flex-none sm:justify-start sm:px-3 forced-colors:focus-visible:outline forced-colors:aria-selected:border forced-colors:aria-selected:[border-color:Highlight]"
            onClick={() => setActive(index)}
            onFocus={() => setActive(index)}
            onKeyDown={(event) => {
              const { key } = event;
              let next: number;
              if (key === (wide ? "ArrowDown" : "ArrowRight")) {
                next = (index + 1) % sections.length;
              } else if (key === (wide ? "ArrowUp" : "ArrowLeft")) {
                next = (index - 1 + sections.length) % sections.length;
              } else if (key === "Home" || key === "End") {
                next = key === "Home" ? 0 : sections.length - 1;
              } else {
                return;
              }
              event.preventDefault();
              event.currentTarget.ownerDocument
                .getElementById(tabId(next))
                ?.focus();
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      {/* Keep feature-owned UI (e.g. the API key form) mounted until the dialog closes. */}
      {sections.map(({ label, slot }, index) => (
        <section
          key={slot}
          id={panelId(index)}
          role="tabpanel"
          aria-labelledby={tabId(index)}
          hidden={active !== index}
          tabIndex={active === index ? 0 : -1}
          className="min-w-0 space-y-3 overflow-y-auto rounded-md p-1 pt-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:pl-5 sm:pt-1"
        >
          <h3 className="text-sm font-semibold">{label}</h3>
          <Slot name={slot} />
        </section>
      ))}
    </div>
  );
}
