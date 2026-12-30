"use client";

import { cloneElement, type HTMLAttributes, type ReactElement } from "react";
import type {
  ContextMenuOptions,
  ContextMenuPlacement,
} from "./context-menu-types";
import { useContextMenu } from "./use-context-menu";

type TriggerProps = HTMLAttributes<HTMLElement> & { disabled?: boolean };

interface ContextMenuProps extends ContextMenuOptions {
  trigger: ReactElement<TriggerProps>;
  side?: ContextMenuPlacement["side"];
  align?: ContextMenuPlacement["align"];
  activation?: "click" | "contextmenu";
}

export function ContextMenu({
  trigger,
  side,
  align = "end",
  activation = "click",
  ...options
}: ContextMenuProps) {
  const available = options.enabled !== false && !trigger.props.disabled;
  const menu = useContextMenu({
    ...options,
    enabled: available,
    label: options.label ?? trigger.props["aria-label"],
  });
  const pointMenu = activation === "contextmenu";
  function toggle(anchor: HTMLElement, keyboard: boolean) {
    if (menu.isOpen) menu.dismiss(true);
    else {
      const { x, bottom: y } = anchor.getBoundingClientRect();
      menu.openAt({ x, y }, { anchor, side, align, keyboard });
    }
  }
  return cloneElement(trigger, {
    "aria-haspopup": available ? "menu" : undefined,
    "aria-expanded": available ? menu.isOpen : undefined,
    onClick(event) {
      trigger.props.onClick?.(event);
      if (
        !event.defaultPrevented &&
        available &&
        !pointMenu &&
        event.detail === 0
      )
        toggle(event.currentTarget, true);
    },
    onPointerDown(event) {
      trigger.props.onPointerDown?.(event);
      if (
        event.defaultPrevented ||
        !available ||
        pointMenu ||
        event.button !== 0 ||
        event.ctrlKey
      )
        return;
      event.preventDefault();
      toggle(event.currentTarget, false);
    },
    onContextMenu(event) {
      trigger.props.onContextMenu?.(event);
      if (event.defaultPrevented || !available || !pointMenu) return;
      event.preventDefault();
      event.stopPropagation();
      const element = event.currentTarget;
      const returnFocus = element.matches("button, a[href]")
        ? element
        : element.querySelector<HTMLElement>("a[href], button");
      menu.openAt(
        { x: event.clientX, y: event.clientY },
        { returnFocus: returnFocus ?? undefined },
      );
    },
    onKeyDown(event) {
      trigger.props.onKeyDown?.(event);
      if (event.defaultPrevented || event.repeat || !available) return;
      const contextKey =
        event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
      if (
        pointMenu
          ? !contextKey
          : !["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)
      )
        return;
      event.preventDefault();
      const anchor =
        pointMenu && event.target instanceof HTMLElement
          ? event.target
          : event.currentTarget;
      const { x, bottom: y } = anchor.getBoundingClientRect();
      if (
        !pointMenu &&
        menu.isOpen &&
        (event.key === "Enter" || event.key === " ")
      )
        menu.dismiss(true);
      else
        menu.openAt(
          { x, y },
          {
            anchor,
            side,
            align: pointMenu ? "start" : align,
            keyboard: true,
          },
        );
    },
  });
}
