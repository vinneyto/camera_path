import type {
  ContextMenuOptions,
  ContextMenuPlacement,
  ContextMenuPosition,
  ContextMenuRequest,
} from "./context-menu-types";

export function createContextMenuManager() {
  let request: ContextMenuRequest | null = null;
  let nextId = 0;
  let restoreId: number | undefined;
  const listeners = new Set<() => void>();
  const owners = new Map<symbol, ContextMenuOptions>();

  function publish(next: ContextMenuRequest | null) {
    request = next;
    for (const listener of listeners) listener();
  }

  function dismiss(id: number, restoreFocus = false) {
    if (request?.id !== id) return;
    restoreId = restoreFocus ? id : undefined;
    publish(null);
  }

  return {
    read: () => request,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open(
      owner: symbol,
      position: ContextMenuPosition,
      placement: ContextMenuPlacement,
    ) {
      const options = owners.get(owner);
      if (!options?.items.length || options.enabled === false) return;
      const guard = options.captureGuard?.();
      if (guard && !guard()) return;
      const active = document.activeElement;
      const returnFocus =
        placement.returnFocus ??
        placement.anchor ??
        (request && active?.closest("[data-app-context-menu]")
          ? request.placement.returnFocus
          : active instanceof HTMLElement
            ? active
            : undefined);
      restoreId = undefined;
      publish({
        id: ++nextId,
        owner,
        options,
        scope: options.scope,
        position,
        placement: { ...placement, returnFocus },
        guard,
      });
    },
    configure(owner: symbol, options: ContextMenuOptions) {
      owners.set(owner, options);
      if (request?.owner !== owner) return;
      if (
        !options.items.length ||
        options.enabled === false ||
        options.scope !== request.scope ||
        (request.guard && !request.guard())
      ) {
        dismiss(request.id);
      } else if (options !== request.options) {
        publish({ ...request, options });
      }
    },
    select(id: number, itemId: string) {
      if (request?.id !== id) return;
      const options = owners.get(request.owner);
      if (
        !options ||
        options.enabled === false ||
        (request.guard && !request.guard())
      ) {
        dismiss(id);
        return;
      }
      const item = options.items.find((candidate) => candidate.id === itemId);
      if (!item || item.disabled) return;
      dismiss(id, options.restoreFocusOnSelect !== false);
      options.onSelect(itemId);
    },
    dismiss,
    retire(owner: symbol) {
      owners.delete(owner);
      if (request?.owner === owner) dismiss(request.id);
    },
    dismissOwner(owner: symbol, restoreFocus = false) {
      if (request?.owner === owner) dismiss(request.id, restoreFocus);
    },
    dismissScope(scope: symbol) {
      if (request?.scope === scope) dismiss(request.id);
    },
    dismissAll() {
      restoreId = undefined;
      if (request) dismiss(request.id);
    },
    restoreFocus(closed: ContextMenuRequest) {
      if (request || restoreId !== closed.id) return;
      restoreId = undefined;
      const element = closed.placement.returnFocus;
      if (element?.isConnected && !element.closest("[inert]"))
        element.focus({ preventScroll: true });
    },
  };
}

export type ContextMenuManager = ReturnType<typeof createContextMenuManager>;
