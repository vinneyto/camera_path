"use client";
import type { CommandPaletteCommand } from "../types";
import { ArrowLeft, Check, Search, X } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useCommandPaletteViewport } from "./use-command-palette-viewport";
import { useMobileCommandLayout } from "./use-mobile-command-layout";

interface CommandPaletteProps {
  commands: CommandPaletteCommand[];
  disabled?: boolean;
  floatingOnMobile?: boolean;
}

const firstOption = { index: 0, reveal: false };

export function CommandPalette({
  commands,
  disabled = false,
  floatingOnMobile = false,
}: CommandPaletteProps) {
  const mobile = useMobileCommandLayout(floatingOnMobile);
  const [open, setOpen] = useState(false);
  const [commandId, setCommandId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(firstOption);
  const activeIndex = active.index;
  const rootRef = useRef<HTMLDivElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);
  const listPointer = useRef<{
    x: number;
    y: number;
    keyboardScrolled: boolean;
  } | null>(null);
  const listId = useId();
  useCommandPaletteViewport(mobile && open, rootRef, listRef);
  const command = commands.find((item) => item.id === commandId);
  const items = command && "items" in command ? command.items : commands;
  const filtered = items.filter((item) =>
    `${item.label} ${"searchText" in item ? (item.searchText ?? "") : ""}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  const loading = command && "items" in command && command.loading;
  const error = command && "items" in command && command.error;

  useLayoutEffect(() => {
    const list = listRef.current;
    const option = activeOptionRef.current;
    if (!active.reveal || !list || !option) return;

    // Measure the scrollport inside its border without scrolling any ancestor.
    const top = list.getBoundingClientRect().top + list.clientTop;
    const bottom = top + list.clientHeight;
    const row = option.getBoundingClientRect();
    const delta =
      row.top < top
        ? Math.floor(row.top - top)
        : Math.max(0, Math.ceil(row.bottom - bottom));
    if (!delta) return;

    // Scrolling can send mouseenter to a new row under a stationary pointer.
    if (listPointer.current) listPointer.current.keyboardScrolled = true;
    list.scrollTop += delta;
  }, [active]);

  function reset() {
    if (listPointer.current) listPointer.current.keyboardScrolled = false;
    setOpen(false);
    setCommandId(null);
    setQuery("");
    setActive(firstOption);
  }

  function trackPointer(x: number, y: number) {
    const pointer = listPointer.current;
    if (pointer?.x !== x || pointer.y !== y) {
      listPointer.current = { x, y, keyboardScrolled: false };
    }
  }

  const dismissOutside = useEffectEvent((event: PointerEvent) => {
    if (
      event.target instanceof Node &&
      !rootRef.current?.contains(event.target)
    ) {
      reset();
    }
  });
  useEffect(() => {
    if (!mobile || !open) return;
    // The scene can handle pointer down without moving focus out of the field.
    const handlePointerDown = (event: PointerEvent) => dismissOutside(event);
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [mobile, open]);

  function closeToLauncher() {
    flushSync(reset);
    launcherRef.current?.focus({ preventScroll: true });
  }

  function choose(index: number) {
    const item = filtered[index];
    if (!item || disabled || item.disabled || command?.disabled) return;
    if (command && "items" in command) {
      command.onSelectItem(item.id);
      reset();
      inputRef.current?.blur();
    } else {
      const selected = commands.find((candidate) => candidate.id === item.id);
      if (!selected) return;
      if ("items" in selected) {
        setCommandId(selected.id);
        setQuery("");
        setActive(firstOption);
        inputRef.current?.focus();
      } else {
        selected.onSelect();
        reset();
        inputRef.current?.blur();
      }
    }
  }

  function goBack() {
    setCommandId(null);
    setQuery("");
    setActive(firstOption);
    inputRef.current?.focus();
  }

  if (mobile && !open) {
    return (
      <button
        aria-label="Open command search"
        className="pointer-events-auto grid size-11 place-items-center rounded-full border bg-background/95 text-foreground shadow-lg focus-visible:outline-2 focus-visible:outline-ring md:hidden"
        disabled={disabled}
        onClick={() => {
          // Mount the visible field and focus it in this tap, not an effect:
          // iOS needs the original user gesture to present the keyboard.
          flushSync(() => setOpen(true));
          inputRef.current?.focus({ preventScroll: true });
        }}
        ref={launcherRef}
        type="button"
      >
        <Search aria-hidden="true" className="size-5" />
      </button>
    );
  }

  return (
    <div
      className={`pointer-events-auto relative rounded-lg border bg-background/95 text-xs shadow-lg transition-colors hover:border-foreground/30 hover:bg-accent/40 focus-within:border-foreground/40 ${floatingOnMobile && !open ? "hidden md:block" : ""}`}
      ref={rootRef}
      style={mobile ? { top: "var(--command-palette-offset, 0px)" } : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          reset();
        }
      }}
      onMouseDown={(event) => {
        // A button tap in Safari can blur the field before the click runs.
        if (
          mobile &&
          open &&
          event.target instanceof Element &&
          event.target.closest("button")
        ) {
          event.preventDefault();
        }
      }}
      onMouseLeave={() => {
        listPointer.current = null;
      }}
      onMouseMove={({ clientX, clientY }) => trackPointer(clientX, clientY)}
      onMouseOverCapture={({ clientX, clientY }) =>
        trackPointer(clientX, clientY)
      }
      onKeyDown={(event) => {
        if (mobile && open && event.key === "Escape") {
          event.preventDefault();
          if (command) goBack();
          else closeToLauncher();
        }
      }}
    >
      <div className="flex items-center gap-2 px-3">
        {command ? (
          <button
            aria-label="Back to commands"
            className="rounded p-1 hover:bg-accent"
            onClick={goBack}
            type="button"
          >
            <ArrowLeft className="size-4" />
          </button>
        ) : (
          <Search aria-hidden="true" className="size-4 text-muted-foreground" />
        )}
        <input
          aria-controls={listId}
          aria-expanded={open}
          aria-label={command ? `Search ${command.label}` : "Search commands"}
          className={`${mobile ? "h-11" : "h-8"} min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground`}
          disabled={disabled}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(firstOption);
          }}
          onFocus={() => {
            setActive(firstOption);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              if (mobile) return;
              event.preventDefault();
              if (command) goBack();
              else {
                setOpen(false);
                setQuery("");
                inputRef.current?.blur();
              }
            } else if (
              (event.key === "ArrowDown" || event.key === "ArrowUp") &&
              filtered.length
            ) {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setActive(({ index }) => ({
                index: open
                  ? (index + step + filtered.length) % filtered.length
                  : 0,
                reveal: true,
              }));
              setOpen(true);
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (open) choose(activeIndex);
              else {
                setActive(firstOption);
                setOpen(true);
              }
            }
          }}
          placeholder={
            command ? `Search ${command.label}…` : "Search commands…"
          }
          ref={inputRef}
          role="combobox"
          value={query}
        />
        {mobile && (
          <button
            aria-label="Close command search"
            className="grid size-8 shrink-0 place-items-center rounded hover:bg-accent"
            onClick={closeToLauncher}
            type="button"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        )}
      </div>
      {open && (
        <div
          className={`absolute left-0 right-0 top-full z-30 mt-1 overflow-y-auto rounded-lg border bg-background p-1 shadow-lg ${mobile ? "max-h-[min(16rem,var(--command-palette-list-height,16rem))] overscroll-contain" : "max-h-64"}`}
          id={listId}
          onWheel={({ clientX: x, clientY: y }) => {
            listPointer.current = { x, y, keyboardScrolled: false };
          }}
          ref={listRef}
          role="listbox"
        >
          {command && (
            <p className="px-2 py-1 font-medium text-muted-foreground">
              {command.label}
            </p>
          )}
          {loading ? (
            <p className="px-2 py-2 text-muted-foreground">Loading…</p>
          ) : error ? (
            <p className="px-2 py-2 text-destructive" role="alert">
              {error}
            </p>
          ) : filtered.length ? (
            filtered.map((item, index) => (
              <button
                aria-selected={activeIndex === index}
                className="block w-full rounded px-2 py-2 text-left hover:bg-accent aria-selected:bg-accent disabled:opacity-50"
                disabled={disabled || command?.disabled || item.disabled}
                key={item.id}
                onClick={() => choose(index)}
                onMouseEnter={({ clientX: x, clientY: y }) => {
                  const pointer = listPointer.current;
                  if (
                    active.reveal &&
                    pointer?.keyboardScrolled &&
                    pointer.x === x &&
                    pointer.y === y
                  ) {
                    return;
                  }
                  setActive({ index, reveal: false });
                }}
                ref={activeIndex === index ? activeOptionRef : undefined}
                role="option"
                type="button"
              >
                <span className="flex items-center justify-between gap-2">
                  {item.label}
                  {"checked" in item && item.checked === true && (
                    <Check aria-hidden="true" className="size-3.5" />
                  )}
                </span>
              </button>
            ))
          ) : (
            <p className="px-2 py-2 text-muted-foreground">
              {command && "items" in command && !query
                ? command.emptyMessage
                : "No matches."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
