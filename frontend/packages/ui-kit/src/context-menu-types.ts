import type { ReactNode } from "react";

export interface ContextMenuPosition {
  x: number;
  y: number;
}

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  hotkey?: string;
  disabled?: boolean;
  destructive?: boolean;
}

export interface ContextMenuOptions {
  items: readonly ContextMenuItem[];
  onSelect: (id: string) => void;
  enabled?: boolean;
  label?: string;
  modal?: boolean;
  zIndex?: number;
  restoreFocusOnSelect?: boolean;
  scope?: symbol;
  captureGuard?: () => () => boolean;
}

export interface ContextMenuPlacement {
  anchor?: HTMLElement;
  returnFocus?: HTMLElement;
  side?: "top" | "bottom";
  align?: "start" | "end";
  keyboard?: boolean;
}

export interface ContextMenuRequest {
  id: number;
  owner: symbol;
  options: ContextMenuOptions;
  scope?: symbol;
  position: ContextMenuPosition;
  placement: ContextMenuPlacement;
  guard?: () => boolean;
}
