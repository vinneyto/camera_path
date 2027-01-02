// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUserSettingsStore } from "@camera-path/store";
import { EDITOR_SETTINGS_SESSION_HEADER } from "@camera-path/api/identity/editor-settings-session";
import {
  getEditorSettings,
  updateEditorSettings,
} from "@camera-path/api/client/generated/client";
import type { EditorSettings } from "@camera-path/types/api";
import { createUserSettingsActions } from "./create-user-settings-actions";
import { ACCENT_COLOR_KEY, EDITOR_SETTINGS_KEY } from "./editor-settings-key";

vi.mock("@camera-path/api/client/generated/client", () => ({
  getEditorSettings: vi.fn(),
  updateEditorSettings: vi.fn(),
}));
const A = "editor-a-session";
const B = "editor-b-session";
const options = (session: string) => ({
  headers: { [EDITOR_SETTINGS_SESSION_HEADER]: session },
});
const response = (data: EditorSettings = {}) => ({
  data,
  status: 200 as const,
  headers: new Headers(),
});
const cache = () =>
  JSON.parse(localStorage.getItem(EDITOR_SETTINGS_KEY) ?? "{}");
const seed = (record: unknown, accent = "#10243a") => {
  localStorage.setItem(EDITOR_SETTINGS_KEY, JSON.stringify(record));
  localStorage.setItem(ACCENT_COLOR_KEY, accent);
};
let store: ReturnType<typeof createUserSettingsStore>;
let actions: ReturnType<typeof createUserSettingsActions>;
let reload: ReturnType<typeof vi.spyOn>;
const settings = () => store.getState().userSettings;
const setEditorSession = (sessionId: string) =>
  actions.setAuth({ kind: "editor", sessionId });

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  store = createUserSettingsStore();
  actions = createUserSettingsActions(store);
  vi.mocked(getEditorSettings).mockResolvedValue(response());
  vi.mocked(updateEditorSettings).mockResolvedValue(response());
  reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("restores all cached values synchronously and never reads or writes a guest profile", async () => {
  actions.setAuth({ kind: "guest" });
  seed({
    webgpu_tile_renderer: true,
    show_grid: false,
    gaussian_dpr: "system",
  });
  actions.restore();
  expect(settings()).toMatchObject({
    webGpuTileRenderer: true,
    showGrid: false,
    gaussianDpr: "system",
    accentColor: "#10243a",
    ready: true,
    loading: false,
  });
  await actions.save({ show_grid: true });
  actions.setAccentColor("#aabbcc");
  expect(cache()).toEqual({
    webgpu_tile_renderer: true,
    show_grid: true,
    gaussian_dpr: "system",
  });
  expect(localStorage.getItem(ACCENT_COLOR_KEY)).toBe("#aabbcc");
  expect(getEditorSettings).not.toHaveBeenCalled();
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it("uses defaults for invalid cached fields and retains a valid sibling", () => {
  seed(
    { webgpu_tile_renderer: "yes", show_grid: false, gaussian_dpr: 1 },
    "orange",
  );
  actions.restore();
  expect(settings()).toMatchObject({
    webGpuTileRenderer: false,
    showGrid: false,
    gaussianDpr: "1x",
    accentColor: "#c57642",
    ready: true,
  });
});

it("merges valid saved fields individually and ignores missing or invalid values and failed reads", async () => {
  seed({
    webgpu_tile_renderer: false,
    show_grid: false,
    gaussian_dpr: "system",
  });
  actions.restore();
  vi.mocked(getEditorSettings).mockResolvedValueOnce(
    response({
      show_grid: true,
      gaussian_dpr: "bad",
      accent_color: null,
    } as unknown as EditorSettings),
  );
  await setEditorSession(A);
  expect(getEditorSettings).toHaveBeenCalledExactlyOnceWith(options(A));
  expect(settings()).toMatchObject({
    webGpuTileRenderer: false,
    showGrid: true,
    gaussianDpr: "system",
    accentColor: "#10243a",
  });
  expect(cache()).toEqual({
    webgpu_tile_renderer: false,
    show_grid: true,
    gaussian_dpr: "system",
  });
  vi.mocked(getEditorSettings).mockRejectedValueOnce(new Error("Offline"));
  await actions.retry();
  expect(localStorage.getItem(ACCENT_COLOR_KEY)).toBe("#10243a");
  expect(settings()).toMatchObject({
    ready: true,
    loading: false,
    error: null,
    showGrid: true,
  });
  expect(updateEditorSettings).not.toHaveBeenCalled();
});

it("populates a clean cache, reloads once without live renderer replacement, and reuses it on reboot", async () => {
  vi.mocked(getEditorSettings).mockResolvedValue(
    response({
      webgpu_tile_renderer: true,
      show_grid: false,
      gaussian_dpr: "system",
      accent_color: "#10243a",
    }),
  );
  actions.restore();
  await setEditorSession(A);
  expect(settings().webGpuTileRenderer).toBe(false);
  expect(reload).toHaveBeenCalledOnce();
  expect(cache()).toEqual({
    webgpu_tile_renderer: true,
    show_grid: false,
    gaussian_dpr: "system",
  });
  expect(localStorage.getItem(ACCENT_COLOR_KEY)).toBe("#10243a");
  store = createUserSettingsStore();
  actions = createUserSettingsActions(store);
  actions.restore();
  expect(settings().webGpuTileRenderer).toBe(true);
  await setEditorSession(A);
  expect(reload).toHaveBeenCalledOnce();
});

it("ignores edited fields but reconciles untouched ones from the same held read", async () => {
  actions.restore();
  const held = Promise.withResolvers<ReturnType<typeof response>>();
  vi.mocked(getEditorSettings).mockReturnValueOnce(held.promise);
  const reading = setEditorSession(A);
  expect(settings()).toMatchObject({ ready: true, loading: true });
  await actions.save({ show_grid: false });
  actions.resetAccentColor(); // Even resetting to the current color is an edit.
  held.resolve(
    response({
      show_grid: true,
      gaussian_dpr: "system",
      accent_color: "#10243a",
    }),
  );
  await reading;
  expect(settings()).toMatchObject({
    showGrid: false,
    gaussianDpr: "system",
    accentColor: "#c57642",
  });
  expect(cache()).toEqual({ show_grid: false, gaussian_dpr: "system" });
  expect(updateEditorSettings).toHaveBeenNthCalledWith(
    1,
    { show_grid: false },
    options(A),
  );
  expect(updateEditorSettings).toHaveBeenNthCalledWith(
    2,
    { accent_color: "#c57642" },
    options(A),
  );
});

it("retires an old read even after A → B → A returns to the same session ID", async () => {
  actions.restore();
  const held = Promise.withResolvers<ReturnType<typeof response>>();
  vi.mocked(getEditorSettings)
    .mockReturnValueOnce(held.promise)
    .mockResolvedValueOnce(
      response({ show_grid: false, accent_color: "#bead00" }),
    )
    .mockResolvedValueOnce(
      response({ show_grid: true, accent_color: "#abc123" }),
    );
  const oldA = setEditorSession(A);
  await setEditorSession(B);
  expect(settings().accentColor).toBe("#bead00");
  await setEditorSession(A);
  held.resolve(
    response({
      accent_color: "#dead00",
      webgpu_tile_renderer: true,
      show_grid: false,
    }),
  );
  await oldA;
  expect(settings()).toMatchObject({
    accentColor: "#abc123",
    showGrid: true,
    webGpuTileRenderer: false,
  });
  expect(cache()).toEqual({ show_grid: true });
  expect(reload).not.toHaveBeenCalled();
});

it("keeps sparse inversion fallback scoped to the editor across account and session changes", async () => {
  actions.restore();
  await actions.setAuth({ kind: "editor", userId: "A", sessionId: A });
  await actions.save({ invert_touch_camera_scroll: true });
  expect(settings().invertTouchCameraScroll).toBe(true);
  const held = Promise.withResolvers<ReturnType<typeof response>>();
  vi.mocked(getEditorSettings).mockReturnValueOnce(held.promise);
  actions.setAuth({ kind: "transition" });
  const replacement = actions.setAuth({
    kind: "editor",
    userId: "B",
    sessionId: B,
  });
  expect(settings().invertTouchCameraScroll).toBe(false);
  held.resolve(response({ show_grid: false }));
  await replacement;
  expect(settings().invertTouchCameraScroll).toBe(false);
  expect(settings().showGrid).toBe(false);

  store = createUserSettingsStore();
  actions = createUserSettingsActions(store);
  actions.restore();
  await actions.setAuth({
    kind: "editor",
    userId: "A",
    sessionId: "rotated-a",
  });
  expect(settings().invertTouchCameraScroll).toBe(true);
});

it("waits for a signed-in renderer save before reloading and does not reload on failure", async () => {
  actions.restore();
  await setEditorSession(A);
  vi.mocked(updateEditorSettings).mockRejectedValueOnce(
    new Error("Save failed"),
  );
  await actions.save({ webgpu_tile_renderer: true });
  expect(settings().error?.message).toBe("Save failed");
  expect(reload).not.toHaveBeenCalled();
  const held = Promise.withResolvers<ReturnType<typeof response>>();
  vi.mocked(updateEditorSettings).mockReturnValueOnce(held.promise);
  const saving = actions.save({ webgpu_tile_renderer: true });
  expect(settings()).toMatchObject({ saving: true, webGpuTileRenderer: false });
  expect(cache()).toEqual({});
  expect(reload).not.toHaveBeenCalled();
  held.resolve(response({ webgpu_tile_renderer: true }));
  await saving;
  expect(cache()).toEqual({ webgpu_tile_renderer: true });
  expect(settings().webGpuTileRenderer).toBe(false);
  expect(reload).toHaveBeenCalledOnce();
});

it("does not cache or reload obsolete renderer responses or dispatch queued edits after account switch", async () => {
  actions.restore();
  await setEditorSession(A);
  const held = Promise.withResolvers<ReturnType<typeof response>>();
  vi.mocked(updateEditorSettings).mockReturnValueOnce(held.promise);
  const saving = actions.save({ webgpu_tile_renderer: true });
  actions.setAccentColor("#aaddff");
  await setEditorSession(B);
  expect(settings().saving).toBe(false);
  await actions.save({ show_grid: false });
  held.resolve(response({ webgpu_tile_renderer: true }));
  await saving;
  await Promise.resolve();
  expect(updateEditorSettings).toHaveBeenCalledTimes(2);
  expect(updateEditorSettings).toHaveBeenLastCalledWith(
    { show_grid: false },
    options(B),
  );
  expect(cache()).toEqual({ show_grid: false });
  expect(reload).not.toHaveBeenCalled();
});

it("defers a server renderer reload until pending edits finish and lets a newer choice supersede it", async () => {
  actions.restore();
  const reading = Promise.withResolvers<ReturnType<typeof response>>();
  const saving = Promise.withResolvers<ReturnType<typeof response>>();
  vi.mocked(getEditorSettings).mockReturnValueOnce(reading.promise);
  vi.mocked(updateEditorSettings).mockReturnValueOnce(saving.promise);
  const read = setEditorSession(A);
  const first = actions.save({ accent_color: "#10243a" });
  reading.resolve(response({ webgpu_tile_renderer: true }));
  await read;
  expect(cache()).toEqual({});
  expect(reload).not.toHaveBeenCalled();
  const second = actions.save({ webgpu_tile_renderer: false });
  saving.resolve(response());
  await Promise.all([first, second]);
  expect(cache()).toEqual({ webgpu_tile_renderer: false });
  expect(reload).not.toHaveBeenCalled();
});

it("keeps controls usable with blocked storage and never loops a renderer reload", async () => {
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new Error("Storage unavailable");
  });
  actions.restore();
  vi.mocked(getEditorSettings).mockResolvedValueOnce(
    response({
      show_grid: false,
      accent_color: "#aabbcc",
      webgpu_tile_renderer: true,
    }),
  );
  await setEditorSession(A);
  expect(settings()).toMatchObject({
    ready: true,
    showGrid: false,
    accentColor: "#aabbcc",
    webGpuTileRenderer: false,
  });
  expect(reload).not.toHaveBeenCalled();
  await actions.save({ gaussian_dpr: "system" });
  expect(settings().gaussianDpr).toBe("system");
  expect(updateEditorSettings).toHaveBeenCalledExactlyOnceWith(
    { gaussian_dpr: "system" },
    options(A),
  );
});

it("applies optimistic preferences even if the personal save fails", async () => {
  actions.restore();
  await setEditorSession(A);
  vi.mocked(updateEditorSettings).mockRejectedValueOnce(
    new Error("Save failed"),
  );
  await actions.save({ gaussian_dpr: "system" });
  expect(settings()).toMatchObject({
    gaussianDpr: "system",
    saving: false,
    error: new Error("Save failed"),
  });
  expect(cache()).toEqual({ gaussian_dpr: "system" });
});

it("stores wheel and touch direction independently, including account switches and reload", async () => {
  actions.restore();
  await actions.setAuth({ kind: "editor", userId: "A", sessionId: A });
  expect(settings()).toMatchObject({
    invertTouchCameraScroll: false,
    invertWheelCameraScroll: false,
  });
  await actions.save({ invert_wheel_camera_scroll: true });
  expect(settings()).toMatchObject({
    invertTouchCameraScroll: false,
    invertWheelCameraScroll: true,
  });
  expect(updateEditorSettings).toHaveBeenLastCalledWith(
    { invert_wheel_camera_scroll: true },
    options(A),
  );
  await actions.save({ invert_touch_camera_scroll: true });
  await actions.save({ invert_touch_camera_scroll: false });
  expect(settings()).toMatchObject({
    invertTouchCameraScroll: false,
    invertWheelCameraScroll: true,
  });
  await actions.setAuth({ kind: "editor", userId: "B", sessionId: B });
  expect(settings()).toMatchObject({
    invertTouchCameraScroll: false,
    invertWheelCameraScroll: false,
  });
  await actions.save({ invert_touch_camera_scroll: true });
  store = createUserSettingsStore();
  actions = createUserSettingsActions(store);
  actions.restore();
  await actions.setAuth({
    kind: "editor",
    userId: "A",
    sessionId: "rotated-a",
  });
  expect(settings()).toMatchObject({
    invertTouchCameraScroll: false,
    invertWheelCameraScroll: true,
  });
  await actions.setAuth({ kind: "editor", userId: "B", sessionId: B });
  expect(settings()).toMatchObject({
    invertTouchCameraScroll: true,
    invertWheelCameraScroll: false,
  });
});
