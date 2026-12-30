"use client";

import * as Menu from "@radix-ui/react-menu";
import { Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "./lib/cn";
import { CONTEXT_MENU_Z_INDEX } from "./z-order";
import type { ContextMenuRequest } from "./context-menu-types";
import type { ContextMenuManager } from "./create-context-menu-manager";

export function ContextMenuOverlay({
  request,
  manager,
}: {
  request: ContextMenuRequest;
  manager: ContextMenuManager;
}) {
  const { id, options, placement, position } = request;
  const { anchor } = placement;
  const [virtualAnchor] = useState(() => ({
    current: {
      contextElement: anchor,
      getBoundingClientRect: () =>
        anchor?.getBoundingClientRect() ?? new DOMRect(position.x, position.y),
    },
  }));
  // Keep the focus callback stable when the owner refreshes its descriptors.
  const [focusFirstItem] = useState(() => (element: HTMLDivElement | null) => {
    if (!element) return;
    const frame = requestAnimationFrame(() => {
      if (manager.read()?.id === id && element.contains(document.activeElement))
        element
          .querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
          ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });
  useEffect(() => {
    function blur() {
      manager.dismiss(id);
    }
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, [id, manager]);

  return (
    <Menu.Root
      open
      modal={options.modal ?? false}
      onOpenChange={(open) => {
        if (!open) manager.dismiss(id);
      }}
    >
      <Menu.Anchor virtualRef={virtualAnchor} />
      <Menu.Portal>
        <Menu.Content
          data-app-context-menu=""
          aria-label={options.label ?? "Context menu"}
          className="min-w-[min(11rem,calc(100vw-1rem))] overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-xl"
          style={{
            zIndex: options.zIndex ?? CONTEXT_MENU_Z_INDEX,
            maxHeight: "var(--radix-popper-available-height)",
            maxWidth: "var(--radix-popper-available-width)",
          }}
          side={placement.side ?? "bottom"}
          align={placement.align ?? "start"}
          sideOffset={anchor ? 4 : 0}
          collisionPadding={8}
          loop
          ref={placement.keyboard ? focusFirstItem : undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            manager.restoreFocus(request);
          }}
          onEscapeKeyDown={(event) => {
            if (event.defaultPrevented || event.repeat || event.isComposing)
              return;
            event.preventDefault();
            manager.dismiss(id, true);
          }}
          onPointerDownOutside={(event) => {
            // Let the trigger toggle its own open request instead of being
            // dismissed on pointer down and reopened on the ensuing click.
            if (anchor?.contains(event.target as Node)) {
              event.preventDefault();
            } else {
              manager.dismiss(id, options.modal === true);
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {options.items.map((item) => {
            const icon = item.icon ?? (item.destructive ? <Trash2 /> : null);
            return (
              <Menu.Item
                key={item.id}
                textValue={item.label}
                onSelect={(event) => {
                  event.preventDefault();
                  manager.select(id, item.id);
                }}
                disabled={item.disabled}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
                  item.destructive
                    ? "text-destructive data-[highlighted]:bg-destructive/10"
                    : "data-[highlighted]:bg-accent",
                )}
              >
                {icon && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none inline-flex shrink-0 [&>svg]:size-4"
                  >
                    {icon}
                  </span>
                )}
                <span className="min-w-0 flex-1 break-words">{item.label}</span>
                {item.hotkey && (
                  <kbd className="shrink-0 text-[10px] text-muted-foreground">
                    {item.hotkey}
                  </kbd>
                )}
              </Menu.Item>
            );
          })}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
