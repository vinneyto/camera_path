import {
  getUserSettings,
  updateUserSettings,
} from "@camera-path/api/client/generated/client";
import {
  DEFAULT_ACCENT_COLOR,
  type UserSettingsState,
  type UserSettingsStoreApi,
} from "@camera-path/store";
import type { UserSettings, UserSettingsUpdate } from "@camera-path/types/api";
import { EDITOR_SETTINGS_KEY } from "./editor-settings-key";
import { readEditorSettings } from "./read-editor-settings";

const ACCENT_COLOR_KEY = "camera-path-accent-color";
const CHAT_VISIBILITY_KEY = "camera-path-desktop-chat-visible";
const REFRAME_COMMENTS_KEY = "camera-path-always-reframe-desktop-comments";

/** Persistence, mutation status and renderer reloads belong to actions, not selectors. */
export function createUserSettingsActions(store: UserSettingsStoreApi) {
  let canEdit = false;
  let authVersion = 0;
  let editVersion = 0;
  let loadVersion = 0;
  let pendingSaves = 0;
  let loadError: Error | null = null;
  let saveError: Error | null = null;

  function patch(changes: Partial<UserSettingsState["userSettings"]>) {
    store.setState((state) => ({
      userSettings: { ...state.userSettings, ...changes },
    }));
  }
  function status() {
    patch({
      saving: canEdit && pendingSaves > 0,
      error: saveError ?? loadError,
    });
  }
  function preferences(): UserSettings {
    const state = store.getState().userSettings;
    return {
      webgpu_tile_renderer: state.webGpuTileRenderer,
      show_grid: state.showGrid,
      gaussian_dpr: state.gaussianDpr,
    };
  }
  function apply(value: UserSettings) {
    patch({
      webGpuTileRenderer: value.webgpu_tile_renderer ?? false,
      showGrid: value.show_grid ?? true,
      gaussianDpr: value.gaussian_dpr ?? "1x",
    });
  }
  function failure(error: unknown) {
    return error instanceof Error
      ? error
      : new Error("Could not save user settings");
  }
  async function load() {
    const request = ++loadVersion;
    const version = editVersion;
    loadError = null;
    patch({ loading: true });
    status();
    try {
      let fallback: UserSettings = {
        webgpu_tile_renderer: false,
        show_grid: true,
        gaussian_dpr: "1x",
      };
      try {
        fallback = (await getUserSettings()).data;
      } catch {
        /* Offline viewers can still restore their local preferences. */
      }
      if (request !== loadVersion) return;
      if (version === editVersion) {
        const restored = readEditorSettings(fallback);
        localStorage.setItem(EDITOR_SETTINGS_KEY, JSON.stringify(restored));
        apply(restored);
      }
      patch({ loading: false, ready: true });
    } catch (error) {
      if (request !== loadVersion) return;
      loadError = failure(error);
      patch({ loading: false });
    }
    if (request === loadVersion) status();
  }
  async function save(changes: UserSettingsUpdate) {
    if (!store.getState().userSettings.ready || (canEdit && pendingSaves > 0))
      return;
    const previous = preferences();
    const next: UserSettings = { ...previous, ...changes };
    const version = ++editVersion;
    const session = authVersion;
    const editor = canEdit;
    const rendererChanged =
      next.webgpu_tile_renderer !== previous.webgpu_tile_renderer;
    saveError = null;
    if (editor) pendingSaves++;
    status();
    try {
      if (!rendererChanged) {
        localStorage.setItem(EDITOR_SETTINGS_KEY, JSON.stringify(next));
        apply(next);
      }
      if (editor) await updateUserSettings(changes);
      // Late editor responses cannot overwrite viewer edits or reload a new session.
      if (version !== editVersion || session !== authVersion) return;
      if (rendererChanged) {
        localStorage.setItem(EDITOR_SETTINGS_KEY, JSON.stringify(next));
        // Keep the old renderer mounted until the fresh document takes over.
        window.location.reload();
      }
    } catch (error) {
      if (version === editVersion && session === authVersion)
        saveError = failure(error);
    } finally {
      if (editor) pendingSaves--;
      status();
    }
  }
  function setAccentColor(accentColor: string) {
    if (!/^#[0-9a-f]{6}$/i.test(accentColor)) return;
    patch({ accentColor });
    try {
      window.localStorage.setItem(ACCENT_COLOR_KEY, accentColor);
    } catch {
      // The new color still applies to the current session.
    }
  }
  return {
    load,
    retry: load,
    save,
    restoreAccentColor() {
      try {
        const saved = window.localStorage.getItem(ACCENT_COLOR_KEY);
        patch({
          accentColor:
            saved && /^#[0-9a-f]{6}$/i.test(saved)
              ? saved
              : DEFAULT_ACCENT_COLOR,
        });
      } catch {
        // Keep the default even when browser storage is unavailable.
      }
    },
    setAccentColor,
    resetAccentColor() {
      setAccentColor(DEFAULT_ACCENT_COLOR);
    },
    restoreDesktopChatVisibility() {
      try {
        const saved = window.localStorage.getItem(CHAT_VISIBILITY_KEY);
        patch({ desktopChatVisible: saved !== "false" });
      } catch {
        // The default and in-memory state remain usable without storage.
      }
    },
    toggleDesktopChatVisibility() {
      const desktopChatVisible =
        !store.getState().userSettings.desktopChatVisible;
      patch({ desktopChatVisible });
      try {
        window.localStorage.setItem(
          CHAT_VISIBILITY_KEY,
          String(desktopChatVisible),
        );
      } catch {
        // The user's choice still applies for this application session.
      }
    },
    restoreAlwaysReframeDesktopComments() {
      try {
        patch({
          alwaysReframeDesktopComments:
            window.localStorage.getItem(REFRAME_COMMENTS_KEY) === "true",
        });
      } catch {
        // Keep the default when browser storage is unavailable.
      }
    },
    setAlwaysReframeDesktopComments(alwaysReframeDesktopComments: boolean) {
      patch({ alwaysReframeDesktopComments });
      try {
        window.localStorage.setItem(
          REFRAME_COMMENTS_KEY,
          String(alwaysReframeDesktopComments),
        );
      } catch {
        // The current application session still uses the selected preference.
      }
    },
    setCanEdit(value: boolean) {
      if (value !== canEdit) {
        canEdit = value;
        authVersion++;
        saveError = null;
      }
      status();
    },
    cancel() {
      loadVersion++;
      editVersion++;
    },
  };
}
export type UserSettingsActions = ReturnType<typeof createUserSettingsActions>;
