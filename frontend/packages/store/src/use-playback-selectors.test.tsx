// @vitest-environment happy-dom
import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createEditorStore } from "./editor-store";
import { EditorStoreProvider } from "./store-provider";
import { usePlaying } from "./use-playing";
import { useTouchCameraPlayback } from "./use-touch-camera-playback";

it("keeps desktop viewport and playing-only consumers out of time-only React commits", () => {
  const store = createEditorStore();
  const desktop = vi.fn();
  const mobile = vi.fn();
  const playing = vi.fn();
  function Desktop() {
    desktop(useTouchCameraPlayback(false));
    return null;
  }
  function Mobile() {
    mobile(useTouchCameraPlayback(true));
    return null;
  }
  function Playing() {
    playing(usePlaying());
    return null;
  }
  render(
    <EditorStoreProvider store={store}>
      <Desktop />
      <Mobile />
      <Playing />
    </EditorStoreProvider>,
  );
  for (let elapsed = 1; elapsed <= 12; elapsed++) {
    act(() =>
      store.setState((state) => ({ playback: { ...state.playback, elapsed } })),
    );
  }
  expect(desktop).toHaveBeenCalledTimes(1);
  expect(playing).toHaveBeenCalledTimes(1);
  expect(mobile).toHaveBeenCalledTimes(13);
  act(() =>
    store.setState((state) => ({
      playback: { ...state.playback, playing: true },
    })),
  );
  expect(playing).toHaveBeenCalledTimes(2);
  expect(desktop).toHaveBeenCalledTimes(1);
});
