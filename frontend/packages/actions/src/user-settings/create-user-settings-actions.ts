import {
  getEditorSettings,
  updateEditorSettings,
} from "@camera-path/api/client/generated/client";
import type { EditorSettingsAuth } from "@camera-path/api/identity/create-editor-settings-auth";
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
const TOUCH_SCROLL_KEY = "camera-path-invert-touch-camera-scroll";
const WHEEL_SCROLL_KEY = "camera-path-invert-wheel-camera-scroll";
type Field = keyof EditorSettingsUpdate;
interface SessionScope {
  auth: EditorSettingsAuth;
  bootstrapEdits: EditorSettingsUpdate;
  read: symbol | null;
  edits: Partial<Record<Field, number>>;
  pending: number;
  tail: Promise<void> | null;
  renderer: boolean | undefined;
}

/** Persistence, mutation status and renderer reloads belong to actions, not selectors. */
export function createUserSettingsActions(store: UserSettingsStoreApi) {
  // Compare the scope instance, not the ID: A → B → A must retire the first A.
  let scope = newScope({ kind: "unconfirmed" });
  let editVersion = 0;
  let reloading = false;
  const cachedInversion = new Map<string, boolean>();

  function inversionKey(auth: EditorSettingsAuth, preference: string) {
    return auth.kind === "editor"
      ? `${preference}:${auth.userId ?? auth.sessionId}`
      : preference;
  }

  function readInversion(auth: EditorSettingsAuth, preference: string) {
    const key = inversionKey(auth, preference);
    const current = cachedInversion.get(key);
    if (current !== undefined) return current;
    try {
      return localStorage.getItem(key) === "true";
    } catch {
      return false;
    }
  }

  function cacheInversion(
    auth: EditorSettingsAuth,
    preference: string,
    value: boolean,
  ) {
    const key = inversionKey(auth, preference);
    cachedInversion.set(key, value);
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // The preference remains usable in this document.
    }
  }

  function newScope(auth: EditorSettingsAuth): SessionScope {
    return {
      auth,
      bootstrapEdits: {},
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
    const {
      webgpu_tile_renderer,
      show_grid,
      gaussian_dpr,
      accent_color,
      invert_touch_camera_scroll,
      invert_wheel_camera_scroll,
    } = value;
    patch({
      ...(webgpu_tile_renderer !== undefined
        ? { webGpuTileRenderer: webgpu_tile_renderer }
        : {}),
      ...(invert_touch_camera_scroll !== undefined
        ? { invertTouchCameraScroll: invert_touch_camera_scroll }
        : {}),
      ...(invert_wheel_camera_scroll !== undefined
        ? { invertWheelCameraScroll: invert_wheel_camera_scroll }
        : {}),
      ...(show_grid !== undefined ? { showGrid: show_grid } : {}),
      ...(gaussian_dpr !== undefined ? { gaussianDpr: gaussian_dpr } : {}),
      ...(accent_color !== undefined ? { accentColor: accent_color } : {}),
    });
  }
  function cache(value: EditorSettingsUpdate) {
    const {
      accent_color,
      invert_touch_camera_scroll,
      invert_wheel_camera_scroll,
      ...editor
    } = value;
    if (invert_touch_camera_scroll !== undefined)
      cacheInversion(scope.auth, TOUCH_SCROLL_KEY, invert_touch_camera_scroll);
    if (invert_wheel_camera_scroll !== undefined)
      cacheInversion(scope.auth, WHEEL_SCROLL_KEY, invert_wheel_camera_scroll);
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
  async function load(bootstrapEdits: EditorSettingsUpdate = {}) {
    const owner = scope;
    if (owner.auth.kind !== "editor" || reloading) return;
    const read = (owner.read = Symbol());
    const edits = { ...owner.edits };
    patch({ loading: true });
    try {
      const { data } = await getEditorSettings({
        headers: { [EDITOR_SETTINGS_SESSION_HEADER]: owner.auth.sessionId },
      });
      if (scope !== owner || owner.read !== read || reloading) return;
      const valid = validateEditorSettings(data);
      for (const field of Object.keys(valid) as Field[]) {
        // The first GET may have captured the profile before the matching
        // bootstrap edits were sent, even though they predate this GET.
        if (field in bootstrapEdits || edits[field] !== owner.edits[field])
          delete valid[field];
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
    if (owner.auth.kind === "bootstrap") {
      // Only authored fields, in memory, for this exact initial attempt.
      Object.assign(owner.bootstrapEdits, valid);
      if (webgpu_tile_renderer !== undefined)
        patch({ pendingBootstrapRenderer: webgpu_tile_renderer });
    } else if (
      owner.auth.kind === "guest" ||
      owner.auth.kind === "failed" ||
      owner.auth.kind === "unconfirmed"
    ) {
      // This is a new local edit, not a choice retired by an auth event.
      owner.renderer = webgpu_tile_renderer;
      reloadRenderer(owner);
    } else if (owner.auth.kind === "editor") {
      return persist(owner, owner.auth.sessionId, valid);
    }
  }
  async function persist(
    owner: SessionScope,
    sessionId: string,
    valid: EditorSettingsUpdate,
  ) {
    if (owner !== scope || reloading) return;
    const fields = Object.keys(valid) as Field[];
    const versions = { ...owner.edits };
    const { webgpu_tile_renderer } = valid;
    // Keep rapid edits (especially the color input) ordered on the server. An edit
    // queued by a retired session is never sent with a replacement session cookie.
    owner.pending++;
    patch({ saving: true });
    const transmit = async () => {
      if (owner !== scope || reloading) return;
      try {
        await updateEditorSettings(valid, {
          headers: { [EDITOR_SETTINGS_SESSION_HEADER]: sessionId },
        });
        if (
          owner === scope &&
          webgpu_tile_renderer !== undefined &&
          owner.edits.webgpu_tile_renderer === versions.webgpu_tile_renderer
        ) {
          owner.renderer = webgpu_tile_renderer;
        }
      } catch (error) {
        if (
          owner === scope &&
          fields.some((field) => owner.edits[field] === versions[field])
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
    retry: () => load(),
    save,
    restore() {
      if (store.getState().userSettings.ready) return;
      apply({
        ...readEditorSettings(),
        invert_touch_camera_scroll: readInversion(scope.auth, TOUCH_SCROLL_KEY),
        invert_wheel_camera_scroll: readInversion(scope.auth, WHEEL_SCROLL_KEY),
      });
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
    setAuth(auth: EditorSettingsAuth) {
      if (auth === scope.auth) return;
      const previous = scope;
      const owner = (scope = newScope(auth));
      patch({
        error: null,
        loading: false,
        saving: false,
        authTransition: auth.kind === "transition",
        pendingBootstrapRenderer: undefined,
      });
      if (
        owner !== scope ||
        auth.kind === "bootstrap" ||
        auth.kind === "transition" ||
        auth.kind === "unconfirmed"
      )
        return;
      const matchesBootstrap =
        previous.auth.kind === "bootstrap" &&
        previous.auth.attempt === auth.attempt;
      const adopted = matchesBootstrap ? previous.bootstrapEdits : {};
      const inversion = adopted.invert_touch_camera_scroll;
      if (inversion !== undefined)
        cacheInversion(auth, TOUCH_SCROLL_KEY, inversion);
      const wheelInversion = adopted.invert_wheel_camera_scroll;
      if (wheelInversion !== undefined)
        cacheInversion(auth, WHEEL_SCROLL_KEY, wheelInversion);
      patch({
        invertTouchCameraScroll:
          inversion ?? readInversion(auth, TOUCH_SCROLL_KEY),
        invertWheelCameraScroll:
          wheelInversion ?? readInversion(auth, WHEEL_SCROLL_KEY),
      });
      if (owner !== scope) return;
      if (auth.kind !== "editor") {
        // A confirmed guest or a matching failed check may now switch locally.
        // The consumed choice is cached, never queued for a later account.
        owner.renderer = adopted.webgpu_tile_renderer;
        reloadRenderer(owner);
        return;
      }
      if (matchesBootstrap) owner.edits = previous.edits;
      const reading = load(adopted);
      if (Object.keys(adopted).length)
        void persist(owner, auth.sessionId, adopted);
      return reading;
    },
    cancel() {
      // A detached action owner must not accept a fresh local restart.
      scope = newScope({ kind: "transition" });
    },
  };
}
export type UserSettingsActions = ReturnType<typeof createUserSettingsActions>;
