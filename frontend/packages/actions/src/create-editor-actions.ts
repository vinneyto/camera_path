import {
  readDesktopCommentSelection,
  type EditorStoreApi,
} from "@camera-path/store";
import type { LibraryAsset } from "@camera-path/types/api";
import type {
  CameraMode,
  CommentPlacementFrame,
  DesktopCommentSelection,
  DesktopCommentPanelSide,
  EditorTool,
  MobilePointSelection,
  SceneWidgetMode,
  SceneSelectionTarget,
  ToolState,
  TouchCameraRouteProgress,
} from "@camera-path/types/editor-state";
import type { SceneObjectUpdate } from "@camera-path/types/scene-object-update";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import type { SceneObject } from "@camera-path/types/api";
import { appendChatReference } from "./append-chat-reference";
import { createCaptureGroupCommentPlacement } from "./capture-group-comment-placement";
import { createSceneReviewActions } from "./create-scene-review-actions";
import { readPreviewTrajectory } from "@camera-path/store/read-preview-trajectory";
import { hasProjectCameraView } from "@camera-path/trajectory-math";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
const TOUCH_LOOK_PITCH_LIMIT = Math.PI / 2 - 0.001;
type DesktopCommentContact = Readonly<{
  mode: CameraMode;
  isCurrent: (frame?: CommentPlacementFrame) => boolean;
}>;
/** Stable, ordinary Zustand actions, owned by the same project lifetime as the store. */
export function createEditorActions(store: EditorStoreApi) {
  let touchScrollEpoch = 0;
  let desktopFlight:
    | {
        isActive: () => boolean;
        beginReturn: (restartAt?: {
          pathPosition: number;
          elapsed: number;
        }) => boolean;
        reset: () => void;
      }
    | undefined;
  const commentSurfaceEpochs = new WeakMap<object, number>();
  const desktopCameraContacts = new WeakSet<DesktopCommentContact>();
  function captureCommentSurface(hit?: object) {
    const { heldCommentAfter, commentSurfaceEpoch } = store.getState();
    const epoch = (hit && commentSurfaceEpochs.get(hit)) ?? commentSurfaceEpoch;
    return () => {
      const current = store.getState();
      return (
        !heldCommentAfter &&
        !current.heldCommentAfter &&
        current.commentSurfaceEpoch === epoch
      );
    };
  }
  function admitCommentSurface(
    hit: object,
    restoreDraft: boolean,
    epoch: number,
  ) {
    // Reopening local recovery content cannot give its old placement a new epoch.
    if (restoreDraft) return commentSurfaceEpochs.has(hit);
    if (!captureCommentSurface(hit)()) return false;
    commentSurfaceEpochs.set(hit, epoch);
    return true;
  }
  function enteringTrajectorySelection(
    state: ReturnType<EditorStoreApi["getState"]>,
  ) {
    const owner =
      state.tool.activeTool === null &&
      !state.sceneApplyHandoff &&
      readPreviewTrajectory(state)
        ? state.pendingScenePreview?.trajectoryOwner
        : undefined;
    const mobile = state.mobilePointSelection;
    const desktop = state.sceneInteraction.selectedTarget;
    return {
      mobilePointPresentedInCameraView: false,
      mobilePointSelection:
        mobile?.kind === "comment" && owner?.pinIds.includes(mobile.id)
          ? mobile
          : null,
      desktopCommentDraft: null,
      sceneInteraction: {
        ...state.sceneInteraction,
        selectedTarget:
          desktop?.kind !== "comment" || owner?.pinIds.includes(desktop.id)
            ? desktop
            : null,
      },
    };
  }

  function selectSceneTarget({
    target,
    ifCurrentTarget,
    name,
    groupPath,
  }: {
    target: SceneSelectionTarget | null;
    ifCurrentTarget?: SceneSelectionTarget;
    name?: string;
    groupPath?: readonly string[];
  }) {
    store.setState((state) => {
      const current = state.sceneInteraction.selectedTarget;
      if (
        ifCurrentTarget &&
        (current?.kind !== ifCurrentTarget.kind ||
          current.id !== ifCurrentTarget.id)
      )
        return state;
      if (
        target?.kind === "comment" &&
        state.tool.activeTool !== null &&
        state.tool.activeTool !== "comment"
      )
        return state;
      const currentPath = state.sceneInteraction.groupPath;
      const changeScope =
        groupPath !== undefined &&
        (groupPath.length !== currentPath.length ||
          groupPath.some((id, index) => id !== currentPath[index]));
      if (
        changeScope &&
        (state.sceneReview ||
          state.tool.activeTool ||
          state.mobilePointSelection ||
          state.camera.cameraMode !== "orbit" ||
          state.playback.playing)
      )
        return state;
      const same = current?.kind === target?.kind && current?.id === target?.id;
      if (
        same &&
        !changeScope &&
        (!target || !state.desktopCommentDraft) &&
        !state.sceneInteraction.additionalObjectIds.length
      )
        return state;
      return {
        sceneInteraction: {
          ...state.sceneInteraction,
          selectedTarget: target,
          additionalObjectIds: [],
          ...(changeScope ? { groupPath, hoveredObjectId: null } : {}),
        },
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
        state.sceneInteraction.groupPath !==
          previous.sceneInteraction.groupPath ||
        state.sceneInteraction.additionalObjectIds !==
          previous.sceneInteraction.additionalObjectIds ||
        state.desktopCommentDraft !== previous.desktopCommentDraft ||
        state.mobilePointSelection !== previous.mobilePointSelection ||
        state.sceneWriteEpoch !== previous.sceneWriteEpoch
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
    ...createSceneReviewActions(store),
    connectDesktopCameraFlight: (owner: NonNullable<typeof desktopFlight>) => {
      desktopFlight = owner;
      return () => {
        if (desktopFlight === owner) desktopFlight = undefined;
      };
    },
    captureDeferredObjectSelection,
    captureGroupCommentPlacement: createCaptureGroupCommentPlacement(store),
    toggleSceneObjectSelection: (id: string) => {
      store.setState((state) => {
        const scene = state.sceneInteraction;
        if (
          state.sceneReview ||
          state.tool.activeTool ||
          state.desktopCommentDraft ||
          state.mobilePointSelection ||
          scene.selectedTarget?.kind === "comment"
        )
          return state;
        const ids =
          scene.selectedTarget?.kind === "object"
            ? [scene.selectedTarget.id, ...scene.additionalObjectIds]
            : [];
        const next = ids.includes(id)
          ? ids.filter((entry) => entry !== id)
          : [...ids, id];
        const [primary, ...additionalObjectIds] = next;
        return {
          sceneInteraction: {
            ...scene,
            selectedTarget: primary ? { kind: "object", id: primary } : null,
            additionalObjectIds,
          },
        };
      });
    },
    enterSceneGroup: (id: string, objects: readonly SceneObject[]) => {
      store.setState((state) => {
        const interaction = state.sceneInteraction;
        if (
          state.sceneReview ||
          state.tool.activeTool ||
          state.desktopCommentDraft ||
          state.mobilePointSelection ||
          interaction.selectedTarget?.kind === "comment" ||
          state.camera.cameraMode !== "orbit" ||
          state.playback.playing
        )
          return state;
        const scope = createSceneGroupScope(objects, interaction.groupPath);
        if (
          !objects.some((object) => object.id === id && object.group) ||
          scope.selectionId(id) !== id
        )
          return state;
        return {
          sceneInteraction: {
            ...interaction,
            groupPath: [...scope.path, id],
            selectedTarget: null,
            additionalObjectIds: [],
            hoveredObjectId: null,
          },
        };
      });
    },
    exitSceneGroup: () => {
      store.setState((state) => {
        const interaction = state.sceneInteraction;
        const id = interaction.groupPath.at(-1);
        if (
          !id ||
          state.sceneReview ||
          state.tool.activeTool ||
          state.desktopCommentDraft ||
          state.mobilePointSelection ||
          interaction.selectedTarget?.kind === "comment"
        )
          return state;
        return {
          sceneInteraction: {
            ...interaction,
            groupPath: interaction.groupPath.slice(0, -1),
            selectedTarget: { kind: "object", id },
            additionalObjectIds: [],
            hoveredObjectId: null,
          },
        };
      });
    },
    reconcileSceneGroupPath: (objects: readonly SceneObject[]) => {
      store.setState((state) => {
        const interaction = state.sceneInteraction;
        const scope = createSceneGroupScope(objects, interaction.groupPath);
        if (scope.path === interaction.groupPath) return state;
        return {
          sceneInteraction: {
            ...interaction,
            groupPath: scope.path,
            hoveredObjectId: null,
          },
        };
      });
    },
    observeCommentSelection: (
      layout: "desktop" | "mobile",
      observe: (
        selection: DesktopCommentSelection | MobilePointSelection | null,
      ) => void,
    ) => {
      const read =
        layout === "desktop"
          ? readDesktopCommentSelection
          : (state: ReturnType<EditorStoreApi["getState"]>) =>
              state.mobilePointSelection;
      observe(read(store.getState()));
      return store.subscribe((state, previous) => {
        const selection = read(state);
        if (selection !== read(previous)) observe(selection);
      });
    },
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
        const additionalObjectIds = interaction.additionalObjectIds.filter(
          (id) => !removed.has(id),
        );
        const groupDepth = interaction.groupPath.findIndex((id) =>
          removed.has(id),
        );
        if (
          !clearHover &&
          !clearSelection &&
          additionalObjectIds.length ===
            interaction.additionalObjectIds.length &&
          groupDepth < 0
        )
          return state;
        const [nextPrimary, ...nextAdditional] = additionalObjectIds;
        return {
          sceneInteraction: {
            ...interaction,
            additionalObjectIds: clearSelection
              ? nextAdditional
              : additionalObjectIds,
            groupPath:
              groupDepth < 0
                ? interaction.groupPath
                : interaction.groupPath.slice(0, groupDepth),
            ...(clearHover ? { hoveredObjectId: null } : {}),
            ...(clearSelection
              ? {
                  selectedTarget: nextPrimary
                    ? { kind: "object", id: nextPrimary }
                    : null,
                }
              : {}),
          },
        };
      });
    },
    assertSceneEditContext: (tool: EditorTool | null, selectedId?: string) => {
      const state = store.getState();
      if (state.sceneReview)
        throw new Error("Exit scene review before editing the scene.");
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
      const { tool, sceneWriteEpoch } = store.getState();
      return () => {
        const state = store.getState();
        return (
          !state.sceneReview &&
          state.sceneWriteEpoch === sceneWriteEpoch &&
          state.tool === tool
        );
      };
    },
    watchSceneEditContext: (check: () => void) => store.subscribe(check),
    canPointerPlaceCloud: (asset: LibraryAsset) => {
      const { tool, camera, playback, sceneReview } = store.getState();
      return (
        !sceneReview &&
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
      store.setState((state) =>
        state.sceneReview
          ? state
          : {
              sceneInteraction: { ...state.sceneInteraction, widget },
            },
      ),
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
      groupPath,
    }: SceneObjectUpdate & {
      name?: string;
      groupPath?: readonly string[];
    }) => {
      const state = store.getState();
      const preview = readPreviewTrajectory(state);
      if (
        preview &&
        (id === trajectoryObjectId || ifCurrentId === trajectoryObjectId)
      ) {
        if (state.tool.activeTool === null)
          store.setState({
            previewTrajectorySelected:
              id === trajectoryObjectId && !!preview.position_segments.length,
          });
        return;
      }
      if (state.previewTrajectorySelected)
        store.setState({ previewTrajectorySelected: false });
      selectSceneTarget({
        target: id === null ? null : { kind: "object", id },
        ifCurrentTarget:
          typeof ifCurrentId === "string"
            ? { kind: "object", id: ifCurrentId }
            : undefined,
        name,
        groupPath,
      });
    },
    observeCameraMode: (observe: (mode: CameraMode) => void) => {
      observe(store.getState().camera.cameraMode);
      return store.subscribe((state, previous) => {
        const mode = state.camera.cameraMode;
        if (mode !== previous.camera.cameraMode) observe(mode);
      });
    },
    setCameraMode: (cameraMode: CameraMode) =>
      store.setState((state) => {
        if (state.sceneReview) return state;
        if (cameraMode === "orbit") {
          if (state.camera.cameraMode !== "orbit") touchScrollEpoch++;
          return { camera: { cameraMode }, touchCameraLook: null };
        }
        const preview = readPreviewTrajectory(state);
        if (preview && !hasProjectCameraView(preview)) return state;
        if (state.camera.cameraMode !== "trajectory") touchScrollEpoch++;
        const selection = enteringTrajectorySelection(state);
        return {
          ...selection,
          camera: { cameraMode },
          tool: { activeTool: null, pendingCloud: null },
          sceneInteraction: {
            ...selection.sceneInteraction,
            hoveredObjectId: null,
          },
        };
      }),
    toggleTouchCameraLook: () =>
      store.setState((state) => {
        if (
          state.camera.cameraMode !== "trajectory" ||
          state.sceneReview ||
          state.tool.activeTool ||
          (state.mobilePointSelection && state.mobilePointPresentedInCameraView)
        )
          return state;
        touchScrollEpoch++;
        return {
          touchCameraLook: state.touchCameraLook
            ? null
            : { entry: {}, originPitch: null, yaw: 0, pitch: 0 },
          playback: { ...state.playback, playing: false },
        };
      }),
    endTouchCameraLook: () => store.setState({ touchCameraLook: null }),
    setTouchCameraLookOrigin: (entry: object, originPitch: number) =>
      store.setState((state) => {
        const look = state.touchCameraLook;
        return look?.entry === entry
          ? { touchCameraLook: { ...look, originPitch } }
          : state;
      }),
    moveTouchCameraLook: (yaw: number, pitch: number) =>
      store.setState((state) => {
        const look = state.touchCameraLook;
        if (
          !look ||
          look.originPitch === null ||
          (state.mobilePointSelection &&
            state.mobilePointPresentedInCameraView) ||
          state.sceneReview ||
          state.tool.activeTool ||
          state.camera.cameraMode !== "trajectory"
        )
          return state;
        const origin = look.originPitch;
        const min = Math.min(0, -TOUCH_LOOK_PITCH_LIMIT - origin);
        const max = Math.max(0, TOUCH_LOOK_PITCH_LIMIT - origin);
        return {
          touchCameraLook: {
            ...look,
            yaw: look.yaw + yaw,
            pitch: Math.max(min, Math.min(max, look.pitch + pitch)),
          },
        };
      }),
    setActiveTool: (
      activeTool: EditorTool | null,
      {
        commentPlacementModifier,
      }: Pick<ToolState, "commentPlacementModifier"> = {},
    ) =>
      store.setState((state) =>
        state.sceneReview ||
        (activeTool === "comment" &&
          commentPlacementModifier &&
          (state.tool.activeTool !== null || state.playback.playing))
          ? state
          : {
              tool: {
                activeTool,
                pendingCloud:
                  activeTool === "cloud" ? state.tool.pendingCloud : null,
                ...(activeTool === "cloud" &&
                state.tool.explicitPlacementConfirmation
                  ? { explicitPlacementConfirmation: true as const }
                  : {}),
                ...(activeTool === "comment" && commentPlacementModifier
                  ? { commentPlacementModifier }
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
                        state.sceneInteraction.selectedTarget?.kind ===
                        "comment"
                          ? null
                          : state.sceneInteraction.selectedTarget,
                    },
                  }
                : {}),
            },
      ),
    selectDesktopComment: (
      selection: DesktopCommentSelection,
      {
        fromCoordinates = false,
        restoreDraft = false,
        contact,
      }: {
        fromCoordinates?: boolean;
        restoreDraft?: boolean;
        contact?: DesktopCommentContact;
      } = {},
    ) => {
      if (selection.kind === "comment") {
        selectSceneTarget({ target: selection });
        return;
      }
      if (
        contact &&
        (!desktopCameraContacts.delete(contact) ||
          !contact.isCurrent(selection.placementFrame))
      )
        return;
      store.setState((state) => {
        if (
          state.sceneReview ||
          (state.tool.activeTool !== "comment" &&
            !(fromCoordinates && state.tool.activeTool === null)) ||
          (state.camera.cameraMode === "trajectory" &&
            !restoreDraft &&
            (fromCoordinates || !contact)) ||
          state.playback.playing ||
          state.desktopCommentDraft ||
          (fromCoordinates &&
            state.sceneInteraction.selectedTarget?.kind === "comment") ||
          !admitCommentSurface(
            selection.hit,
            restoreDraft,
            state.commentSurfaceEpoch,
          )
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
    applyCommentRouteSelection: (id: string | null, mobile: boolean) =>
      store.setState((state) => {
        const scene = state.sceneInteraction;
        const desktop = scene.selectedTarget;
        const touch = state.mobilePointSelection;
        if (id === null) {
          // A bare/unavailable route clears saved selection, not the current
          // surface draft or an unrelated object selection.
          if (desktop?.kind !== "comment" && touch?.kind !== "comment")
            return state;
          return {
            ...(desktop?.kind === "comment" && {
              sceneInteraction: { ...scene, selectedTarget: null },
            }),
            ...(touch?.kind === "comment" && { mobilePointSelection: null }),
          };
        }

        const current = mobile ? touch : desktop;
        const opposite = mobile ? desktop : touch;
        if (
          current?.kind === "comment" &&
          current.id === id &&
          opposite?.kind !== "comment"
        )
          return state; // Retain the exact marker/draft-save handoff identity.
        const saved = { kind: "comment", id } as const;
        const tool = state.tool.activeTool;
        return {
          // History may restore a thread previously closed by exiting orbit,
          // playing the trajectory, or entering another scene tool.
          ...(state.camera.cameraMode !== "orbit" && {
            camera: { cameraMode: "orbit" },
          }),
          ...(state.playback.playing && {
            playback: { ...state.playback, playing: false },
          }),
          ...(tool !== null &&
            (mobile || tool !== "comment") && {
              tool: { activeTool: null, pendingCloud: null },
            }),
          ...(mobile
            ? {
                mobilePointSelection: saved,
                ...(desktop?.kind === "comment" && {
                  sceneInteraction: { ...scene, selectedTarget: null },
                }),
              }
            : {
                sceneInteraction: {
                  ...scene,
                  selectedTarget: saved,
                  additionalObjectIds: [],
                },
                desktopCommentDraft: null,
                ...(touch?.kind === "comment" && {
                  mobilePointSelection: null,
                }),
              }),
        };
      }),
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
    ) => {
      const saved = { kind: "comment", id } as const;
      store.setState((state) =>
        state.desktopCommentDraft === draft
          ? {
              desktopCommentDraft: null,
              sceneInteraction: {
                ...state.sceneInteraction,
                selectedTarget: saved,
              },
            }
          : state,
      );
      if (store.getState().sceneInteraction.selectedTarget === saved)
        return saved;
    },
    selectMobilePoint: (
      selection: MobilePointSelection,
      { restoreDraft = false }: { restoreDraft?: boolean } = {},
    ) =>
      store.setState((state) => {
        if (
          state.tool.activeTool !== null ||
          (selection.kind === "surface" &&
            (state.playback.playing ||
              state.sceneReview ||
              (state.mobilePointSelection &&
                (state.camera.cameraMode === "orbit" ||
                  state.mobilePointPresentedInCameraView)) ||
              !admitCommentSurface(
                selection.hit,
                restoreDraft,
                state.commentSurfaceEpoch,
              )))
        )
          return state;
        const cameraView = state.camera.cameraMode === "trajectory";
        return {
          mobilePointSelection: selection,
          mobilePointPresentedInCameraView: cameraView,
          ...(cameraView && state.playback.playing
            ? { playback: { ...state.playback, playing: false } }
            : {}),
        };
      }),
    captureCommentSurface,
    captureMobileCameraCommentContact: () => {
      const initial = store.getState();
      const epoch = touchScrollEpoch;
      function isCurrent(frame?: CommentPlacementFrame) {
        if (initial.camera.cameraMode !== "trajectory") return true;
        const state = store.getState();
        if (
          state.camera.cameraMode !== "trajectory" ||
          touchScrollEpoch !== epoch
        )
          return false;
        if (initial.playback.playing) {
          // A tick (or the scroller's pause) can move the live clock ahead of
          // the displayed ray. A seek retires that ray even at the same time.
          return (
            frame?.playbackEpoch === epoch &&
            frame.playback?.playing === true &&
            frame.elapsedSeconds === frame.playback.elapsed
          );
        }
        return (
          !state.playback.playing &&
          state.playback === initial.playback &&
          frame?.elapsedSeconds === state.playback.elapsed &&
          (!frame.playback || frame.playback === state.playback)
        );
      }
      return {
        isCurrent,
        pauseAt(frame?: CommentPlacementFrame) {
          if (
            initial.camera.cameraMode !== "trajectory" ||
            !initial.playback.playing
          )
            return;
          if (!frame?.playback || !isCurrent(frame)) return;
          const { elapsed, pathPosition } = frame.playback;
          store.setState({
            playback: { elapsed, pathPosition, playing: false },
          });
        },
      };
    },
    capturePausedCameraCommentContact: (
      down?: CommentPlacementFrame,
      presented?: (frame?: CommentPlacementFrame) => boolean,
    ): DesktopCommentContact | undefined => {
      const initial = store.getState();
      const mode = initial.camera.cameraMode;
      const epoch = touchScrollEpoch;
      const contact: DesktopCommentContact = {
        mode,
        isCurrent(frame) {
          const state = store.getState();
          return (
            state.camera.cameraMode === mode &&
            !state.playback.playing &&
            (mode === "orbit" ||
              (touchScrollEpoch === epoch &&
                state.tool === initial.tool &&
                state.playback === initial.playback &&
                frame?.playback === state.playback &&
                frame.elapsedSeconds === state.playback.elapsed &&
                presented?.(frame) === true))
          );
        },
      };
      if (!contact.isCurrent(down)) return;
      if (mode === "trajectory") desktopCameraContacts.add(contact);
      return contact;
    },
    closeMobilePoint: (selection: MobilePointSelection) =>
      store.setState((state) =>
        state.mobilePointSelection === selection
          ? { mobilePointSelection: null }
          : state,
      ),
    completeMobileComment: (
      draft: Extract<MobilePointSelection, { kind: "surface" }>,
      id: string,
      { preserveDraft = false } = {},
    ) => {
      const saved = { kind: "comment", id } as const;
      store.setState((state) =>
        state.mobilePointSelection === draft
          ? state.camera.cameraMode === "orbit" || preserveDraft
            ? { mobilePointSelection: saved }
            : {
                mobilePointSelection: null,
                mobilePointPresentedInCameraView: false,
              }
          : state,
      );
      if (store.getState().mobilePointSelection === saved) return saved;
    },
    startCloudPlacement: (
      asset: LibraryAsset,
      { explicitConfirmation = false } = {},
    ) => {
      if (store.getState().sceneReview) return;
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
        !state.sceneReview &&
        state.tool.activeTool === "cloud" &&
        (asset === undefined || state.tool.pendingCloud === asset)
          ? { tool: { activeTool: null, pendingCloud: null } }
          : state,
      ),
    resetPlayback: () => {
      desktopFlight?.reset();
      touchScrollEpoch++;
      store.setState({
        touchCameraLook: null,
        playback: { elapsed: 0, pathPosition: 0, playing: false },
      });
    },
    setPlaybackFrame: (
      { pathPosition, elapsed }: { pathPosition: number; elapsed: number },
      source: "seek" | "sync" = "seek",
    ) =>
      store.setState((state) => {
        if (
          state.sceneReview ||
          (state.camera.cameraMode === "trajectory" &&
            (desktopFlight?.isActive() ||
              state.desktopCommentDraft ||
              (state.mobilePointSelection &&
                state.mobilePointPresentedInCameraView))) ||
          (source === "sync" &&
            (state.playback.touchRoute || state.touchCameraLook))
        )
          return state;
        touchScrollEpoch++;
        return {
          touchCameraLook: null,
          playback: { playing: state.playback.playing, pathPosition, elapsed },
        };
      }),
    getTouchScrollEpoch: () => touchScrollEpoch,
    scrollTouchCamera: (
      epoch: number,
      { elapsed, pathPosition }: { elapsed: number; pathPosition: number },
      touchRoute?: TouchCameraRouteProgress,
    ) => {
      const state = store.getState();
      if (
        epoch !== touchScrollEpoch ||
        state.camera.cameraMode !== "trajectory" ||
        state.sceneReview ||
        state.touchCameraLook ||
        state.tool.activeTool ||
        (state.mobilePointSelection &&
          state.mobilePointPresentedInCameraView) ||
        state.desktopCommentDraft ||
        desktopFlight?.isActive()
      )
        return false;
      store.setState({
        playback: {
          elapsed,
          pathPosition,
          playing: false,
          ...(touchRoute && { touchRoute }),
        },
      });
      return true;
    },
    advancePlayback: (
      delta: number,
      duration: number,
      frameAt: (seconds: number) => { pathPosition: number; elapsed: number },
    ) => {
      store.setState((state) => {
        if (!state.playback.playing) return state;
        const { elapsed, pathPosition } = frameAt(
          state.playback.elapsed + delta,
        );
        return {
          playback: { elapsed, pathPosition, playing: elapsed < duration },
        };
      });
      return store.getState().playback.playing;
    },
    setPlaying: (
      playing: boolean,
      restartAt?: { pathPosition: number; elapsed: number },
    ) =>
      store.setState((state) => {
        if (state.sceneReview) return state;
        if (!playing) return { playback: { ...state.playback, playing } };
        if (
          state.camera.cameraMode === "trajectory" &&
          (state.desktopCommentDraft ||
            (state.mobilePointSelection &&
              state.mobilePointPresentedInCameraView))
        )
          return state;
        if (
          state.camera.cameraMode === "trajectory" &&
          desktopFlight?.beginReturn(restartAt)
        )
          return state;
        touchScrollEpoch++;
        const { elapsed, pathPosition } = restartAt ?? state.playback;
        return {
          ...enteringTrajectorySelection(state),
          playback: { elapsed, pathPosition, playing },
          touchCameraLook: null,
          ...(state.tool.activeTool === "comment"
            ? { tool: { ...state.tool, activeTool: null } }
            : {}),
        };
      }),
  };
}
export type EditorActions = ReturnType<typeof createEditorActions>;
