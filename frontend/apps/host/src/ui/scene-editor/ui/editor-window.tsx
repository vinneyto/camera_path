"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useEditorStoreApi, useProjectId } from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type DesktopCommentSelection,
  type MobilePointSelection,
} from "@camera-path/types/editor-state";
import { useLayoutEffect, useRef } from "react";
import { bindEditorWindowSession } from "../bind-editor-window-session";
import type { EditorRenderer } from "../editor-window-api";
import { isEditorPoint } from "../is-editor-point";

export function EditorWindow({
  requestedRenderer,
  unavailable,
}: {
  requestedRenderer: EditorRenderer;
  unavailable?: string;
}) {
  const projectId = useProjectId();
  const actions = useEditorActions();
  const store = useEditorStoreApi();
  const {
    frameCapture,
    orbitCamera,
    canvasSelection,
    commentComposer,
    sceneEdits,
    anchorPlacement,
  } = useViewportServices();
  const mobile = useMobileScene();
  const { canEdit, userId, pending } = useAuth();
  const { data } = useSceneModels();
  const authorized = canEdit && Boolean(userId) && !pending;
  // The externally retained handle must see committed auth/viewport changes
  // without exchanging its identity on every resource update.
  const current = useRef<{
    authorized: boolean;
    userId: string | null;
    mobile: boolean;
    objects?: SceneObject[];
  } | null>(null);
  useLayoutEffect(() => {
    current.current = {
      authorized,
      userId,
      mobile,
      objects: data?.status === 200 ? data.data : undefined,
    };
  }, [authorized, data, mobile, userId]);

  useLayoutEffect(
    () =>
      bindEditorWindowSession(
        window,
        {
          projectId,
          requestedRenderer,
          frameCapture,
          getError: () => unavailable,
          canEdit: () => current.current?.authorized === true,
          getEditorUserId: () => current.current?.userId ?? null,
          getSceneEdits: () => sceneEdits.current,
          getAnchorPlacement: () => anchorPlacement.current,
          getOrbitCamera(forWrite) {
            const { camera, playback, tool } = store.getState();
            if (
              camera.cameraMode !== "orbit" ||
              playback.playing ||
              !orbitCamera.current
            ) {
              throw new Error(
                "The editor camera requires the mounted Orbit view with playback stopped.",
              );
            }
            if (
              forWrite &&
              tool.activeTool !== null &&
              tool.activeTool !== "comment"
            ) {
              throw new Error(
                "Exit the active viewport tool before setting the camera.",
              );
            }
            return orbitCamera.current;
          },
          takeCameraOwnership: () => orbitCamera.takeOwnership(),
          getCanvasSelection() {
            const state = store.getState();
            if (state.camera.cameraMode !== "orbit" || state.playback.playing)
              throw new Error(
                "Canvas selection requires the Orbit view with playback stopped.",
              );
            if (
              state.desktopCommentDraft ||
              state.mobilePointSelection ||
              state.sceneInteraction.selectedTarget?.kind === "comment"
            )
              throw new Error(
                "Close the current comment before using canvas selection.",
              );
            if (state.tool.activeTool !== null || !canvasSelection.current)
              throw new Error(
                "Canvas selection requires the idle viewport tool.",
              );
            return canvasSelection.current;
          },
          openCommentDraft(draft) {
            if (!draft || !isEditorPoint(draft.position))
              throw new TypeError("Invalid world-space comment position.");
            if (
              draft.text !== undefined &&
              (typeof draft.text !== "string" ||
                draft.text.length > MAX_COMMENT_TEXT_LENGTH)
            )
              throw new TypeError("Invalid initial comment text.");
            const position = [...draft.position] as typeof draft.position;
            const sceneObjectId = draft.sceneObjectId ?? null;
            const state = store.getState();
            const ui = current.current!;
            if (state.camera.cameraMode !== "orbit" || state.playback.playing) {
              throw new Error(
                "Stop playback and switch to Orbit before opening a comment draft.",
              );
            }
            if (
              state.desktopCommentDraft ||
              state.mobilePointSelection ||
              state.sceneInteraction.selectedTarget?.kind === "comment"
            ) {
              throw new Error(
                "Close the current comment before opening another draft.",
              );
            }
            if (
              state.tool.activeTool !== null &&
              (ui.mobile || state.tool.activeTool !== "comment")
            ) {
              throw new Error(
                "Exit the active viewport tool before opening a comment draft.",
              );
            }
            if (
              sceneObjectId !== null &&
              (typeof sceneObjectId !== "string" ||
                !ui.objects?.some(
                  (object) =>
                    object.id === sceneObjectId &&
                    object.project_id === projectId &&
                    !object.light &&
                    !object.skybox,
                ))
            ) {
              throw new Error(
                "The comment attachment must be a loaded project scene placement ID.",
              );
            }
            const browserDraft = {
              id: crypto.randomUUID(),
              text: draft.text ?? "",
            };
            const selection: Extract<
              DesktopCommentSelection | MobilePointSelection,
              { kind: "surface" }
            > = ui.mobile
              ? {
                  kind: "surface",
                  browserDraft,
                  modelId: sceneObjectId,
                  hit: { position, normal: null },
                }
              : {
                  kind: "surface",
                  browserDraft,
                  hit: { position, normal: null, sceneObjectId },
                };
            if ("modelId" in selection) {
              actions.selectMobilePoint(selection);
            } else {
              actions.selectDesktopComment(selection, {
                fromCoordinates: true,
              });
            }
            return (assertWritable) =>
              commentComposer.submit(selection, () => {
                assertWritable();
                const state = store.getState();
                const activeTool = state.tool.activeTool;
                if (
                  current.current?.mobile !== ui.mobile ||
                  state.camera.cameraMode !== "orbit" ||
                  state.playback.playing ||
                  (activeTool !== null &&
                    (ui.mobile || activeTool !== "comment")) ||
                  (ui.mobile
                    ? state.mobilePointSelection
                    : state.desktopCommentDraft) !== selection
                )
                  throw new Error("This comment draft is no longer active.");
              });
          },
        },
        store,
      ),
    [
      actions,
      anchorPlacement,
      canvasSelection,
      commentComposer,
      frameCapture,
      orbitCamera,
      projectId,
      requestedRenderer,
      sceneEdits,
      store,
      unavailable,
    ],
  );
  return null;
}
