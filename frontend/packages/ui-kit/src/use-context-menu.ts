"use client";

import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useContextMenuManager } from "./context-menu-provider";
import type {
  ContextMenuOptions,
  ContextMenuPlacement,
  ContextMenuPosition,
} from "./context-menu-types";

const emptySubscription = () => () => {};

export function useContextMenu(options: ContextMenuOptions) {
  const manager = useContextMenuManager();
  const [owner] = useState(() => Symbol());
  // The renderer and scene pointer handlers can outlive the render that opened
  // a menu. Read permissions, the items and the callback from the committed owner.
  useLayoutEffect(() => {
    manager?.configure(owner, options);
  }, [manager, options, owner]);
  useLayoutEffect(() => () => manager?.retire(owner), [manager, owner]);
  const isOpen = useSyncExternalStore(
    manager?.subscribe ?? emptySubscription,
    () => manager?.read()?.owner === owner,
    () => false,
  );
  return {
    isOpen,
    openAt: (
      position: ContextMenuPosition,
      placement: ContextMenuPlacement = {},
    ) => manager?.open(owner, position, placement),
    dismiss: (restoreFocus = false) =>
      manager?.dismissOwner(owner, restoreFocus),
  };
}
