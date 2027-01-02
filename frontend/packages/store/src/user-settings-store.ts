import { createStore, type StoreApi } from "zustand/vanilla";

export const DEFAULT_ACCENT_COLOR = "#c57642";

export interface UserSettingsState {
  userSettings: {
    desktopChatVisible: boolean;
    alwaysReframeDesktopComments: boolean;
    invertTouchCameraScroll: boolean;
    invertWheelCameraScroll: boolean;
    accentColor: string;
    webGpuTileRenderer: boolean;
    pendingBootstrapRenderer?: boolean;
    showGrid: boolean;
    gaussianDpr: "1x" | "system";
    loading: boolean;
    saving: boolean;
    authTransition: boolean;
    ready: boolean;
    error: Error | null;
  };
}
export type UserSettingsStoreApi = StoreApi<UserSettingsState>;

/** Application lifetime: preferences must survive switching project stores. */
export function createUserSettingsStore(): UserSettingsStoreApi {
  return createStore<UserSettingsState>(() => ({
    userSettings: {
      desktopChatVisible: true,
      alwaysReframeDesktopComments: false,
      invertTouchCameraScroll: false,
      invertWheelCameraScroll: false,
      accentColor: DEFAULT_ACCENT_COLOR,
      webGpuTileRenderer: false,
      showGrid: true,
      gaussianDpr: "1x",
      loading: true,
      saving: false,
      authTransition: false,
      ready: false,
      error: null,
    },
  }));
}
