"use client";

import { useConfirmedEditorSession } from "@camera-path/api";
import { Slot, type SlotName } from "@camera-path/slots";
import { Button } from "@camera-path/ui-kit";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";

const commonSections = [
  { label: "Profile", slot: "profile.account" },
  { label: "Appearance", slot: "settings.appearance" },
  { label: "Graphics", slot: "settings.graphics" },
  { label: "Editor", slot: "settings.editor" },
] as const satisfies readonly { label: string; slot: SlotName }[];
const agentProvider = {
  label: "Agent provider",
  slot: "settings.agentProvider",
} as const;

const wideQuery = "(min-width: 40rem)"; // Tailwind's sm breakpoint.

export function ProfileSettingsSections({ open }: { open: boolean }) {
  const id = useId();
  const editorSession = useConfirmedEditorSession();
  const sections = editorSession
    ? [...commonSections, agentProvider]
    : commonSections;
  const [selection, setSelection] = useState<{
    index: number;
    session?: typeof editorSession;
  }>({ index: 0 });
  const [showDetail, setDrilledIn] = useState(false);
  const [wide, setWide] = useState(
    () => typeof window !== "undefined" && window.matchMedia(wideQuery).matches,
  );
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const portaledFocus = useRef<HTMLElement | null>(null);
  const selectionAvailable =
    selection.index < commonSections.length ||
    (editorSession !== null && selection.session === editorSession);
  const active = selectionAvailable ? selection.index : 0;
  const drilledIn = showDetail && selectionAvailable;
  const mobileDetail = !wide && drilledIn;
  const tabId = (index: number) => `${id}-tab-${index}`;
  const panelId = (index: number) => `${id}-panel-${index}`;
  const detailTitleId = `${id}-detail-title`;
  const select = (index: number) =>
    setSelection({
      index,
      session: index === commonSections.length ? editorSession : undefined,
    });

  useLayoutEffect(() => {
    const media = window.matchMedia(wideQuery);
    function onLayoutChange({ matches }: MediaQueryListEvent) {
      const focused = root.current?.ownerDocument.activeElement;
      if (focused && root.current?.contains(focused)) {
        const inList = list.current?.contains(focused);
        // Record focus before the next layout can hide its current owner.
        restoreFocus.current = matches
          ? focused === back.current
          : drilledIn
            ? Boolean(inList)
            : !inList;
      } else if (!matches && focused && focused === portaledFocus.current) {
        // Keep the portal's opener visible for its own close autofocus.
        setDrilledIn(true);
      }
      setWide(matches);
    }
    media.addEventListener("change", onLayoutChange);
    return () => media.removeEventListener("change", onLayoutChange);
  }, [drilledIn]);

  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (mobileDetail) {
      back.current?.focus();
    } else {
      root.current?.ownerDocument
        .getElementById(`${id}-tab-${active}`)
        ?.focus();
    }
  }, [active, id, mobileDetail, wide]);

  return (
    <div
      ref={root}
      onFocusCapture={({ currentTarget, target }) => {
        // React focus events from child portals still pass through this section shell.
        portaledFocus.current = currentTarget.contains(target) ? null : target;
      }}
      className={`grid min-h-0 sm:grid-cols-[9rem_minmax(0,1fr)] sm:grid-rows-1 ${mobileDetail ? "grid-rows-[auto_minmax(0,1fr)]" : "grid-rows-1"}`}
    >
      <div
        ref={list}
        hidden={mobileDetail}
        aria-label="Settings sections"
        aria-orientation={wide ? "vertical" : undefined}
        role={wide ? "tablist" : "group"}
        className="flex flex-col gap-1 overflow-y-auto overscroll-y-contain scroll-py-1 p-1 sm:border-r sm:pr-4"
      >
        {sections.map(({ label }, index) => (
          <Button
            key={label}
            id={tabId(index)}
            type="button"
            variant="ghost"
            role={wide ? "tab" : undefined}
            aria-controls={wide ? panelId(index) : undefined}
            aria-selected={wide ? active === index : undefined}
            tabIndex={wide ? (active === index ? 0 : -1) : undefined}
            className={
              wide
                ? "h-10 min-w-0 flex-none justify-start px-3 text-muted-foreground hover:bg-accent/50 aria-selected:bg-accent aria-selected:font-semibold aria-selected:text-accent-foreground aria-selected:hover:bg-accent motion-reduce:transition-none forced-colors:focus-visible:outline forced-colors:aria-selected:border forced-colors:aria-selected:[border-color:Highlight]"
                : "h-12 flex-none justify-between text-sm hover:bg-accent motion-reduce:transition-none forced-colors:focus-visible:outline"
            }
            onClick={() => {
              select(index);
              if (!wide) {
                restoreFocus.current = true;
                setDrilledIn(true);
              }
            }}
            onFocus={() => select(index)}
            onKeyDown={
              wide
                ? (event) => {
                    const { key } = event;
                    let next: number;
                    if (key === "ArrowDown") {
                      next = (index + 1) % sections.length;
                    } else if (key === "ArrowUp") {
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
                  }
                : undefined
            }
          >
            {label}
            {!wide && (
              <ChevronRight
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
            )}
          </Button>
        ))}
      </div>
      <div hidden={!mobileDetail} className="flex items-center gap-2 pb-2">
        <Button
          ref={back}
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 forced-colors:focus-visible:outline"
          aria-label="Back to settings sections"
          onClick={() => {
            restoreFocus.current = true;
            setDrilledIn(false);
          }}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Button>
        <h3 id={detailTitleId} className="text-sm font-semibold">
          {sections[active].label}
        </h3>
      </div>
      {/* Keep feature-owned UI (e.g. the API key form) mounted until the dialog closes. */}
      {sections.map(({ label, slot }, index) => (
        <section
          key={slot}
          id={panelId(index)}
          role={wide ? "tabpanel" : undefined}
          aria-labelledby={
            wide ? tabId(index) : active === index ? detailTitleId : undefined
          }
          hidden={(!wide && !mobileDetail) || active !== index}
          tabIndex={wide ? (active === index ? 0 : -1) : undefined}
          className="min-w-0 space-y-3 overflow-y-auto rounded-md p-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:pl-5"
        >
          {wide && <h3 className="text-sm font-semibold">{label}</h3>}
          {/* Retire the credential field and its requests when leaving this section. */}
          {slot !== agentProvider.slot ||
          (open && active === index && (wide || mobileDetail)) ? (
            <Slot name={slot} />
          ) : null}
        </section>
      ))}
    </div>
  );
}
