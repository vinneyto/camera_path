import {
  getEditorSettings,
  updateEditorSettings,
} from "@camera-path/api/client/generated/client";
import { EDITOR_SETTINGS_SESSION_HEADER } from "@camera-path/api/identity/editor-settings-session";
import {
  DEFAULT_ACCENT_COLOR,
  type UserSettingsState,
  type UserSettingsStoreApi,
} from "@camera-path/store";
import type { EditorSettingsUpdate } from "@camera-path/types/api";
import { ACCENT_COLOR_KEY, EDITOR_SETTINGS_KEY } from "./editor-settings-key";
import { readEditorSettings } from "./read-editor-settings";
import { validateEditorSettings } from "./validate-editor-settings";

const CHAT_VISIBILITY_KEY = "camera-path-desktop-chat-visible";
const REFRAME_COMMENTS_KEY = "camera-path-always-reframe-desktop-comments";
type Field = keyof EditorSettingsUpdate;
interface SessionScope {
  id: string | null;
  read: symbol | null;
  edits: Partial<Record<Field, number>>;
  pending: number;
  tail: Promise<void> | null;
  renderer: boolean | undefined;
}

/** Persistence, mutation status and renderer reloads belong to actions, not selectors. */
export function createUserSettingsActions(store: UserSettingsStoreApi) {
  // Compare the scope instance, not the ID: A → B → A must retire the first A.
  let scope: SessionScope = newScope(null);
  let editVersion = 0;
  let reloading = false;

  function newScope(id: string | null): SessionScope {
    return {
      id,
      read: null,
      edits: {},
      pending: 0,
      tail: null,
      renderer: undefined,
    };
  }
  function patch(changes: Partial<UserSettingsState["userSettings"]>) {
    store.setState((state) => ({
      userSettings: { ...state.userSettings, ...changes },
    }));
  }
  function apply(value: EditorSettingsUpdate) {
    const { webgpu_tile_renderer, show_grid, gaussian_dpr, accent_color } =
      value;
    patch({
      ...(webgpu_tile_renderer !== undefined
        ? { webGpuTileRenderer: webgpu_tile_renderer }
        : {}),
      ...(show_grid !== undefined ? { showGrid: show_grid } : {}),
      ...(gaussian_dpr !== undefined ? { gaussianDpr: gaussian_dpr } : {}),
      ...(accent_color !== undefined ? { accentColor: accent_color } : {}),
    });
  }
  function cache(value: EditorSettingsUpdate) {
    const { accent_color, ...editor } = value;
    if (Object.keys(editor).length) {
      try {
        const serialized = JSON.stringify({
          ...readEditorSettings(),
          ...editor,
        });
        if (localStorage.getItem(EDITOR_SETTINGS_KEY) !== serialized)
          localStorage.setItem(EDITOR_SETTINGS_KEY, serialized);
      } catch {
        // The current document still uses valid preferences with storage blocked.
      }
    }
    if (accent_color !== undefined) {
      try {
        if (localStorage.getItem(ACCENT_COLOR_KEY) !== accent_color)
          localStorage.setItem(ACCENT_COLOR_KEY, accent_color);
      } catch {
        // The current document still uses the selected accent.
      }
    }
  }
  function reloadRenderer(owner: SessionScope) {
    if (owner !== scope || owner.pending || reloading) return;
    const renderer = owner.renderer;
    owner.renderer = undefined;
    if (renderer === undefined) return;
    cache({ webgpu_tile_renderer: renderer });
    if (renderer === store.getState().userSettings.webGpuTileRenderer) return;
    if (readEditorSettings().webgpu_tile_renderer !== renderer) {
      // A new document could not recover the requested renderer. Keep the current
      // renderer rather than reloading repeatedly or replacing the live canvas.
      patch({
        error: new Error("Browser storage is required to switch renderers."),
      });
      return;
    }
    reloading = true;
    window.location.reload();
  }
  async function load() {
    const owner = scope;
    if (!owner.id) return;
    const read = (owner.read = Symbol());
    const edits = { ...owner.edits };
    patch({ loading: true });
    try {
      const { data } = await getEditorSettings({
        headers: { [EDITOR_SETTINGS_SESSION_HEADER]: owner.id },
      });
      if (scope !== owner || owner.read !== read || reloading) return;
      const valid = validateEditorSettings(data);
      for (const field of Object.keys(valid) as Field[]) {
        if (edits[field] !== owner.edits[field]) delete valid[field];
      }
      const { webgpu_tile_renderer, ...other } = valid;
      cache(other);
      apply(other);
      if (webgpu_tile_renderer !== undefined)
        owner.renderer = webgpu_tile_renderer;
      reloadRenderer(owner);
    } catch {
      // Offline or an older backend: keep the current preferences and never use the shared profile.
    } finally {
      if (scope === owner && owner.read === read) patch({ loading: false });
    }
  }
  async function save(changes: EditorSettingsUpdate) {
    if (!store.getState().userSettings.ready || reloading) return;
    const valid = validateEditorSettings(changes);
    const fields = Object.keys(valid) as Field[];
    if (!fields.length) return;
    const owner = scope;
    const version = ++editVersion;
    for (const field of fields) owner.edits[field] = version;
    const { webgpu_tile_renderer, ...other } = valid;
    // Retire a queued read's change as soon as the user requests a renderer edit.
    if (webgpu_tile_renderer !== undefined) owner.renderer = undefined;
    cache(other);
    apply(other);
    patch({ error: null });
    const session = owner.id;
    if (!session) {
      if (webgpu_tile_renderer !== undefined)
        owner.renderer = webgpu_tile_renderer;
      reloadRenderer(owner);
      return;
    }
    // Keep rapid edits (especially the color input) ordered on the server. An edit
    // queued by a retired session is never sent with a replacement session cookie.
    owner.pending++;
    patch({ saving: true });
    const transmit = async () => {
      if (owner !== scope || reloading) return;
      try {
        await updateEditorSettings(valid, {
          headers: { [EDITOR_SETTINGS_SESSION_HEADER]: session },
        });
        if (
          owner === scope &&
          webgpu_tile_renderer !== undefined &&
          owner.edits.webgpu_tile_renderer === version
        ) {
          owner.renderer = webgpu_tile_renderer;
        }
      } catch (error) {
        if (
          owner === scope &&
          fields.some((field) => owner.edits[field] === version)
        )
          patch({
            error:
              error instanceof Error
                ? error
                : new Error("Could not save user settings"),
          });
      }
    };
    const job = owner.tail ? owner.tail.then(transmit) : transmit();
    owner.tail = job;
    await job;
    owner.pending--;
    if (owner.tail === job) owner.tail = null;
    if (owner !== scope) return;
    patch({ saving: owner.pending > 0 });
    reloadRenderer(owner);
  }
  return {
    retry: load,
    save,
    restore() {
      if (store.getState().userSettings.ready) return;
      apply(readEditorSettings());
      try {
        apply(
          validateEditorSettings({
            accent_color: localStorage.getItem(ACCENT_COLOR_KEY),
          }),
        );
      } catch {
        // Keep the default even when browser storage is unavailable.
      }
      patch({ ready: true, loading: false });
    },
    setAccentColor(accentColor: string) {
      void save({ accent_color: accentColor });
    },
    resetAccentColor() {
      void save({ accent_color: DEFAULT_ACCENT_COLOR });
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
    setSession(id: string | null) {
      if (id === scope.id) return;
      scope = newScope(id);
      patch({ error: null, loading: false, saving: false });
      return load();
    },
    cancel() {
      scope = newScope(null);
    },
  };
}
export type UserSettingsActions = ReturnType<typeof createUserSettingsActions>;
