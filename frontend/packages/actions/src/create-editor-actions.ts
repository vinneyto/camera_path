import type { CommentScenePreview, EditorStoreApi } from "@camera-path/store";
import type { LibraryAsset } from "@camera-path/types/api";
import type {
  CameraMode,
  DesktopCommentSelection,
  DesktopCommentPanelSide,
  EditorTool,
  MobilePointSelection,
  SceneWidgetMode,
  SceneSelectionTarget,
} from "@camera-path/types/editor-state";
import type { SceneObjectUpdate } from "@camera-path/types/scene-object-update";
import { appendChatReference } from "./append-chat-reference";
/** Stable, ordinary Zustand actions, owned by the same project lifetime as the store. */
export function createEditorActions(store: EditorStoreApi) {
  function selectSceneTarget({
    target,
    ifCurrentTarget,
    name,
  }: {
    target: SceneSelectionTarget | null;
    ifCurrentTarget?: SceneSelectionTarget;
    name?: string;
  }) {
    store.setState((state) => {
      const current = state.sceneInteraction.selectedTarget;
      if (state.commentScenePreview?.restoring) return state;
      if (
        ifCurrentTarget &&
        (current?.kind !== ifCurrentTarget.kind ||
          current.id !== ifCurrentTarget.id)
      )
        return state;
      if (
        target?.kind === "comment" &&
        ((!state.commentScenePreview &&
          state.tool.activeTool !== null &&
          state.tool.activeTool !== "comment") ||
          state.camera.cameraMode !== "orbit" ||
          state.playback.playing)
      )
        return state;
      const same = current?.kind === target?.kind && current?.id === target?.id;
      if (same && (!target || !state.desktopCommentDraft)) return state;
      return {
        sceneInteraction: { ...state.sceneInteraction, selectedTarget: target },
        ...(!same && state.commentScenePreview && current?.kind === "comment"
          ? { commentScenePreview: null }
          : {}),
        ...(target ? { desktopCommentDraft: null } : {}),
        ...(!same && target?.kind === "object" && name
          ? {
              chatComposer: {
                message: appendChatReference(state.chatComposer.message, name),
              },
            }
          : {}),
      };
    });
  }

  // An async result may suggest an object, but must never override a later
  // user interaction (even A -> B -> A) or an already open comment editor.
  // The observer is scoped to the mutation, not the project lifetime.
  function captureDeferredObjectSelection() {
    const before = store.getState();
    let active = true;
    let changed = Boolean(
      before.sceneInteraction.selectedTarget?.kind === "comment" ||
      before.desktopCommentDraft ||
      before.mobilePointSelection,
    );
    const unsubscribe = store.subscribe((state, previous) => {
      if (
        state.sceneInteraction.selectedTarget !==
          previous.sceneInteraction.selectedTarget ||
        state.desktopCommentDraft !== previous.desktopCommentDraft ||
        state.mobilePointSelection !== previous.mobilePointSelection
      )
        changed = true;
    });
    function release() {
      if (!active) return;
      active = false;
      unsubscribe();
    }
    return {
      trySelect(id: string) {
        if (!active) return;
        release();
        if (!changed) selectSceneTarget({ target: { kind: "object", id } });
      },
      release,
    };
  }
  return {
    captureDeferredObjectSelection,
    isCommentScenePreviewActive: () =>
      Boolean(store.getState().commentScenePreview),
    showCommentScenePreview: (preview: CommentScenePreview) =>
      store.setState(({ tool, desktopCommentDraft, mobilePointSelection }) => ({
        commentScenePreview: preview,
        ...(desktopCommentDraft?.kind === "surface" &&
        desktopCommentDraft.browserDraft
          ? { desktopCommentDraft: null }
          : {}),
        ...(mobilePointSelection?.kind === "surface" &&
        mobilePointSelection.browserDraft
          ? { mobilePointSelection: null }
          : {}),
        ...(tool.activeTool === "comment" || tool.activeTool === "anchor-height"
          ? { tool: { ...tool, activeTool: null } }
          : {}),
      })),
    setCommentSceneRestoring: (owner: string, restoring: boolean) => {
      const { commentScenePreview } = store.getState();
      if (commentScenePreview?.owner !== owner) return false;
      store.setState({
        commentScenePreview: { ...commentScenePreview, restoring },
      });
      return true;
    },
    closeCommentScenePreview: (owner: string) =>
      store.setState((state) =>
        state.commentScenePreview?.owner === owner
          ? { commentScenePreview: null }
          : state,
      ),
    changeChatMessage: (message: string) =>
      store.setState({ chatComposer: { message } }),
    acceptChatMessage: (submitted: string) =>
      store.setState((state) =>
        state.chatComposer.message === submitted
          ? { chatComposer: { message: "" } }
          : state,
      ),
    referenceChatObject: (name: string) =>
      store.setState((state) => ({
        chatComposer: {
          message: appendChatReference(state.chatComposer.message, name),
        },
      })),
    clearRemovedSceneObjects: (ids: readonly string[]) => {
      const removed = new Set(ids);
      store.setState((state) => {
        const interaction = state.sceneInteraction;
        const clearHover =
          interaction.hoveredObjectId !== null &&
          removed.has(interaction.hoveredObjectId);
        const clearSelection =
          interaction.selectedTarget?.kind === "object" &&
          removed.has(interaction.selectedTarget.id);
        if (!clearHover && !clearSelection) return state;
        return {
          sceneInteraction: {
            ...interaction,
            ...(clearHover ? { hoveredObjectId: null } : {}),
            ...(clearSelection ? { selectedTarget: null } : {}),
          },
        };
      });
    },
    assertSceneEditContext: (tool: EditorTool | null, selectedId?: string) => {
      const state = store.getState();
      if (state.commentScenePreview)
        throw new Error("Comment scene history is read-only.");
      if (state.camera.cameraMode !== "orbit" || state.playback.playing)
        throw new Error("Scene edits require stopped Orbit view.");
      const target = state.sceneInteraction.selectedTarget;
      if (
        state.desktopCommentDraft ||
        state.mobilePointSelection ||
        target?.kind === "comment"
      )
        throw new Error("Close the current comment before editing the scene.");
      if (
        state.tool.activeTool !== tool ||
        (selectedId !== undefined &&
          (target?.kind !== "object" || target.id !== selectedId))
      )
        throw new Error(
          "The required scene tool or selection is no longer active.",
        );
    },
    captureSceneEditTool: () => {
      const tool = store.getState().tool;
      return () => store.getState().tool === tool;
    },
    watchSceneEditContext: (check: () => void) => store.subscribe(check),
    canPointerPlaceCloud: (asset: LibraryAsset) => {
      const { tool, camera, playback } = store.getState();
      return (
        tool.activeTool === "cloud" &&
        tool.pendingCloud === asset &&
        !tool.explicitPlacementConfirmation &&
        camera.cameraMode === "orbit" &&
        !playback.playing
      );
    },
    finishObjectTransform: () =>
      store.setState((state) =>
        state.tool.activeTool === "object-transform"
          ? { tool: { ...state.tool, activeTool: null } }
          : state,
      ),
    setSceneWidget: (widget: SceneWidgetMode) =>
      store.setState((state) => ({
        sceneInteraction: { ...state.sceneInteraction, widget },
      })),
    hoverObject: ({ id, ifCurrentId }: SceneObjectUpdate) =>
      store.setState((state) => {
        const current = state.sceneInteraction.hoveredObjectId;
        if (
          (ifCurrentId !== undefined && current !== ifCurrentId) ||
          current === id
        )
          return state;
        return {
          sceneInteraction: { ...state.sceneInteraction, hoveredObjectId: id },
        };
      }),
    selectSceneTarget,
    // Existing object callers share the canonical target action; conditional
    // object removal must never clear a selected comment with the same ID.
    selectObject: ({
      id,
      ifCurrentId,
      name,
    }: SceneObjectUpdate & { name?: string }) => {
      selectSceneTarget({
        target: id === null ? null : { kind: "object", id },
        ifCurrentTarget:
          typeof ifCurrentId === "string"
            ? { kind: "object", id: ifCurrentId }
            : undefined,
        name,
      });
    },
    setCameraMode: (cameraMode: CameraMode) =>
      store.setState((state) => ({
        camera: { cameraMode },
        ...(cameraMode === "trajectory"
          ? {
              tool: { activeTool: null, pendingCloud: null },
              mobilePointSelection: null,
              desktopCommentDraft: null,
              sceneInteraction: {
                ...state.sceneInteraction,
                hoveredObjectId: null,
                selectedTarget:
                  state.sceneInteraction.selectedTarget?.kind === "comment"
                    ? null
                    : state.sceneInteraction.selectedTarget,
              },
            }
          : {}),
      })),
    setActiveTool: (activeTool: EditorTool | null) =>
      store.setState((state) => {
        // The placement shortcut clears its tool on unmount; that must not
        // dismiss the mobile sheet that just entered preview.
        if (state.commentScenePreview) return state;
        return {
          tool: {
            activeTool,
            pendingCloud:
              activeTool === "cloud" ? state.tool.pendingCloud : null,
            ...(activeTool === "cloud" &&
            state.tool.explicitPlacementConfirmation
              ? { explicitPlacementConfirmation: true as const }
              : {}),
          },
          mobilePointSelection: null,
          ...(activeTool &&
          activeTool !== "comment" &&
          activeTool !== "anchor-height"
            ? {
                desktopCommentDraft: null,
                sceneInteraction: {
                  ...state.sceneInteraction,
                  selectedTarget:
                    state.sceneInteraction.selectedTarget?.kind === "comment"
                      ? null
                      : state.sceneInteraction.selectedTarget,
                },
              }
            : {}),
        };
      }),
    selectDesktopComment: (
      selection: DesktopCommentSelection,
      { fromCoordinates = false }: { fromCoordinates?: boolean } = {},
    ) => {
      if (selection.kind === "comment") {
        selectSceneTarget({ target: selection });
        return;
      }
      store.setState((state) => {
        if (
          state.commentScenePreview ||
          (state.tool.activeTool !== "comment" &&
            !(fromCoordinates && state.tool.activeTool === null)) ||
          state.camera.cameraMode !== "orbit" ||
          state.playback.playing ||
          state.desktopCommentDraft
        )
          return state;
        return {
          desktopCommentDraft: selection,
          sceneInteraction: {
            ...state.sceneInteraction,
            selectedTarget:
              state.sceneInteraction.selectedTarget?.kind === "comment"
                ? null
                : state.sceneInteraction.selectedTarget,
          },
        };
      });
    },
    setDesktopCommentPanelSide: (side: DesktopCommentPanelSide) =>
      store.setState((state) =>
        state.desktopCommentPanelSide === side
          ? state
          : { desktopCommentPanelSide: side },
      ),
    closeDesktopComment: (selection: DesktopCommentSelection) => {
      if (selection.kind === "comment") {
        // Preserve the stale-panel identity guard: an old close must not
        // deselect a later opening of even the same comment.
        if (store.getState().sceneInteraction.selectedTarget === selection)
          selectSceneTarget({ target: null, ifCurrentTarget: selection });
        return;
      }
      store.setState((state) =>
        state.desktopCommentDraft === selection
          ? { desktopCommentDraft: null }
          : state,
      );
    },
    closeDeletedDesktopComment: (pinId: string) =>
      selectSceneTarget({
        target: null,
        ifCurrentTarget: { kind: "comment", id: pinId },
      }),
    completeDesktopComment: (
      draft: Extract<DesktopCommentSelection, { kind: "surface" }>,
      id: string,
    ) =>
      store.setState((state) =>
        state.desktopCommentDraft === draft
          ? {
              desktopCommentDraft: null,
              sceneInteraction: {
                ...state.sceneInteraction,
                selectedTarget: { kind: "comment", id },
              },
            }
          : state,
      ),
    selectMobilePoint: (selection: MobilePointSelection) =>
      store.setState((state) => {
        if (
          state.commentScenePreview ||
          state.tool.activeTool !== null ||
          state.camera.cameraMode !== "orbit" ||
          state.playback.playing ||
          (selection.kind === "surface" && state.mobilePointSelection)
        )
          return state;
        return { mobilePointSelection: selection };
      }),
    closeMobilePoint: (selection: MobilePointSelection) =>
      store.setState((state) =>
        state.mobilePointSelection === selection &&
        !state.commentScenePreview?.restoring
          ? { mobilePointSelection: null, commentScenePreview: null }
          : state,
      ),
    completeMobileComment: (
      draft: Extract<MobilePointSelection, { kind: "surface" }>,
      id: string,
    ) =>
      store.setState((state) =>
        state.mobilePointSelection === draft
          ? { mobilePointSelection: { kind: "comment", id } }
          : state,
      ),
    startCloudPlacement: (
      asset: LibraryAsset,
      { explicitConfirmation = false } = {},
    ) => {
      const pendingCloud = { ...asset };
      store.setState((state) => ({
        camera: { cameraMode: "orbit" },
        tool: {
          activeTool: "cloud",
          pendingCloud,
          ...(explicitConfirmation
            ? { explicitPlacementConfirmation: true as const }
            : {}),
        },
        mobilePointSelection: null,
        desktopCommentDraft: null,
        sceneInteraction: {
          ...state.sceneInteraction,
          hoveredObjectId: null,
          selectedTarget:
            state.sceneInteraction.selectedTarget?.kind === "comment"
              ? null
              : state.sceneInteraction.selectedTarget,
        },
      }));
      return pendingCloud;
    },
    cancelCloudPlacement: (asset?: LibraryAsset) =>
      store.setState((state) =>
        state.tool.activeTool === "cloud" &&
        (asset === undefined || state.tool.pendingCloud === asset)
          ? { tool: { activeTool: null, pendingCloud: null } }
          : state,
      ),
    resetPlayback: () =>
      store.setState({
        playback: { elapsed: 0, pathPosition: 0, playing: false },
      }),
    setPlaybackFrame: ({
      pathPosition,
      elapsed,
    }: {
      pathPosition: number;
      elapsed: number;
    }) =>
      store.setState((state) => ({
        playback: { ...state.playback, pathPosition, elapsed },
      })),
    setPlaying: (playing: boolean) =>
      store.setState((state) => ({
        playback: { ...state.playback, playing },
        ...(playing
          ? {
              mobilePointSelection: null,
              desktopCommentDraft: null,
              sceneInteraction: {
                ...state.sceneInteraction,
                selectedTarget:
                  state.sceneInteraction.selectedTarget?.kind === "comment"
                    ? null
                    : state.sceneInteraction.selectedTarget,
              },
              ...(state.tool.activeTool === "comment"
                ? { tool: { ...state.tool, activeTool: null } }
                : {}),
            }
          : {}),
      })),
  };
}
export type EditorActions = ReturnType<typeof createEditorActions>;
