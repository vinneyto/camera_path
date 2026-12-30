"use client";

import type { ContextMenuOptions } from "@camera-path/ui-kit/context-menu-types";
import { useContextMenu } from "@camera-path/ui-kit/use-context-menu";
import { useViewportServices } from "./viewport-provider";

export function useSceneContextMenu(
  options: Omit<ContextMenuOptions, "scope" | "captureGuard">,
) {
  const { menuScope, captureMenuGuard } = useViewportServices();
  return useContextMenu({
    ...options,
    scope: menuScope,
    captureGuard: captureMenuGuard,
  });
}
