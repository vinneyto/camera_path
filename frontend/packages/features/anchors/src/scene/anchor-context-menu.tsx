"use client";

import type { ReactNode } from "react";
import type { ContextMenuPosition } from "@camera-path/ui-kit/context-menu-types";
import { useSceneContextMenu } from "@camera-path/scene-runtime/viewport/use-scene-context-menu";

export function AnchorContextMenu({
  label,
  enabled,
  deleting,
  onDelete,
  children,
}: {
  label: string;
  enabled: boolean;
  deleting: boolean;
  onDelete: () => void;
  children: (openAt: (position: ContextMenuPosition) => void) => ReactNode;
}) {
  const menu = useSceneContextMenu({
    enabled,
    items: [
      {
        id: "delete",
        label: `Delete anchor ${label}`,
        destructive: true,
        disabled: deleting,
      },
    ],
    onSelect: onDelete,
  });
  return children(menu.openAt);
}
