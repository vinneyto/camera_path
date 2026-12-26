// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createEditorStore } from "./editor-store";
import { EditorStoreProvider } from "./store-provider";
import { useCameraState } from "./use-camera-state";
import { usePlaybackState } from "./use-playback-state";
import { useEditorTool } from "./use-editor-tool";
import { useDesktopCommentPanelSide } from "./use-desktop-comment-panel-side";
import { useSceneInteraction } from "./use-scene-interaction";
import { useChatComposerState } from "./use-chat-composer-state";

afterEach(cleanup);

it.each([
  {
    section: "desktopCommentPanelSide" as const,
    hook: useDesktopCommentPanelSide,
    next: "right" as const,
  },
  {
    section: "chatComposer" as const,
    hook: useChatComposerState,
    next: { message: "Place @Chair 01 at @A" },
  },
  {
    section: "camera" as const,
    hook: useCameraState,
    next: { cameraMode: "trajectory" as const },
  },
  {
    section: "playback" as const,
    hook: usePlaybackState,
    next: { elapsed: 1, pathPosition: 0.5, playing: true },
  },
  {
    section: "tool" as const,
    hook: useEditorTool,
    next: { activeTool: "comment" as const, pendingCloud: null },
  },
  {
    section: "sceneInteraction" as const,
    hook: useSceneInteraction,
    next: {
      hoveredObjectId: "a",
      selectedTarget: { kind: "object", id: "a" },
      additionalObjectIds: ["b"],
      groupPath: ["parent-group"],
      widget: "position",
    },
  },
])(
  "subscribes only to $section and never exposes the root store",
  ({ section, hook, next }) => {
    const store = createEditorStore();
    const reads = vi.fn();
    const { result } = renderHook<unknown, unknown>(
      () => {
        reads();
        return hook();
      },
      {
        wrapper: ({ children }) => (
          <EditorStoreProvider store={store}>{children}</EditorStoreProvider>
        ),
      },
    );
    expect(result.current).toEqual(
      section === "sceneInteraction"
        ? {
            hoveredObjectId: null,
            selectedObjectId: null,
            additionalObjectIds: [],
            groupPath: [],
            widget: "position",
          }
        : store.getState()[section],
    );
    const before = reads.mock.calls.length;
    const unrelated =
      section === "tool"
        ? { camera: { cameraMode: "trajectory" as const } }
        : { tool: { activeTool: "comment" as const, pendingCloud: null } };
    act(() => store.setState(unrelated));
    expect(reads).toHaveBeenCalledTimes(before);
    act(() => store.setState({ [section]: next }));
    expect(result.current).toEqual(
      section === "sceneInteraction"
        ? {
            hoveredObjectId: "a",
            selectedObjectId: "a",
            additionalObjectIds: ["b"],
            groupPath: ["parent-group"],
            widget: "position",
          }
        : next,
    );
    expect(reads.mock.calls.length).toBeGreaterThan(before);
  },
);
