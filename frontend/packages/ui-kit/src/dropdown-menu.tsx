"use client";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@camera-path/ui-kit/lib/cn";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit/z-order";

interface DropdownMenuProps {
  trigger: ReactNode;
  items: {
    label: string;
    icon?: ReactNode;
    onSelect: () => void;
    destructive?: boolean;
    disabled?: boolean;
  }[];
  onCloseAutoFocus?: ComponentProps<typeof Menu.Content>["onCloseAutoFocus"];
  align?: ComponentProps<typeof Menu.Content>["align"];
  side?: ComponentProps<typeof Menu.Content>["side"];
  zIndex?: number;
  modal?: ComponentProps<typeof Menu.Root>["modal"];
}

export function DropdownMenu({
  trigger,
  items,
  onCloseAutoFocus,
  align = "end",
  side,
  zIndex = CONTEXT_MENU_Z_INDEX,
  modal = true,
}: DropdownMenuProps) {
  return (
    <Menu.Root modal={modal}>
      <Menu.Trigger asChild>{trigger}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          align={align}
          side={side}
          sideOffset={4}
          onCloseAutoFocus={onCloseAutoFocus}
          className="min-w-44 rounded-md border bg-popover p-1 text-popover-foreground shadow-xl"
          style={{ zIndex }}
        >
          {items.map((item) => (
            <Menu.Item
              key={item.label}
              disabled={item.disabled}
              onSelect={item.onSelect}
              className={cn(
                "cursor-pointer rounded-sm px-2 py-1.5 text-xs outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
                item.icon ? "flex items-center gap-2" : undefined,
                item.destructive
                  ? "text-destructive data-[highlighted]:bg-destructive/10"
                  : "data-[highlighted]:bg-accent",
              )}
            >
              {item.icon ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none inline-flex shrink-0 [&>svg]:size-4"
                >
                  {item.icon}
                </span>
              ) : null}
              {item.label}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
