"use client";

import { useSyncExternalStore } from "react";
import { useAuth } from "./auth-provider";

export function useConfirmedEditorSession() {
  const { editorSettingsAuth } = useAuth();
  const auth = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    () => null,
  );
  return auth?.kind === "editor" ? auth : null;
}
