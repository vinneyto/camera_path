"use client";
import {
  createUserSettingsActions,
  UserSettingsActionsProvider,
} from "@camera-path/actions";
import { useEditorSessionCache } from "@camera-path/api/identity/use-editor-session-cache";
import {
  createUserSettingsStore,
  UserSettingsStoreProvider,
} from "@camera-path/store";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { getAppAccentContrastColor } from "./get-app-accent-contrast-color";

/** Host owns one settings store/action set for the whole application. */
export function UserSettingsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createUserSettingsStore);
  const [actions] = useState(() => createUserSettingsActions(store));
  const session = useEditorSessionCache();
  useLayoutEffect(() => {
    actions.restoreAlwaysReframeDesktopComments();
    actions.restoreDesktopChatVisibility();
    actions.restore();
    const updateAccent = () => {
      const accent = store.getState().userSettings.accentColor;
      const style = document.documentElement.style;
      style.setProperty("--app-accent", accent);
      style.setProperty(
        "--app-accent-contrast",
        getAppAccentContrastColor(accent),
      );
    };
    updateAccent();
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.userSettings.accentColor !== previous.userSettings.accentColor)
        updateAccent();
    });
    return () => {
      unsubscribe();
      document.documentElement.style.removeProperty("--app-accent");
      document.documentElement.style.removeProperty("--app-accent-contrast");
    };
  }, [actions, store]);
  useLayoutEffect(() => {
    // Observe authority changes even when React batches consecutive session updates.
    const sync = () => actions.setSession(session.read()?.session_id ?? null);
    const unsubscribe = session.subscribe(sync);
    sync();
    return () => {
      unsubscribe();
      actions.cancel();
    };
  }, [actions, session]);
  return (
    <UserSettingsStoreProvider store={store}>
      <UserSettingsActionsProvider actions={actions}>
        {children}
      </UserSettingsActionsProvider>
    </UserSettingsStoreProvider>
  );
}
