"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  createContextMenuManager,
  type ContextMenuManager,
} from "./create-context-menu-manager";
import { ContextMenuOverlay } from "./context-menu-overlay";

const MenuContext = createContext<ContextMenuManager | null>(null);

export function ContextMenuProvider({
  children,
  routeKey,
}: {
  children: ReactNode;
  routeKey?: string;
}) {
  const [manager] = useState(createContextMenuManager);
  const request = useSyncExternalStore(
    manager.subscribe,
    manager.read,
    () => null,
  );
  useLayoutEffect(() => () => manager.dismissAll(), [manager, routeKey]);
  return (
    <MenuContext.Provider value={manager}>
      {children}
      {request && (
        <ContextMenuOverlay
          key={request.id}
          request={request}
          manager={manager}
        />
      )}
    </MenuContext.Provider>
  );
}

export function useContextMenuManager() {
  return useContext(MenuContext);
}
