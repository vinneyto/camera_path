"use client";
import {
  createUserSettingsActions,
  UserSettingsActionsProvider,
} from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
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
  const { editorSettingsAuth } = useAuth();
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
    const unsubscribe = editorSettingsAuth.subscribe(actions.setAuth);
    void actions.setAuth(editorSettingsAuth.read());
    return () => {
      unsubscribe();
      actions.cancel();
    };
  }, [actions, editorSettingsAuth]);
  return (
    <UserSettingsStoreProvider store={store}>
      <UserSettingsActionsProvider actions={actions}>
        {children}
      </UserSettingsActionsProvider>
    </UserSettingsStoreProvider>
  );
}
