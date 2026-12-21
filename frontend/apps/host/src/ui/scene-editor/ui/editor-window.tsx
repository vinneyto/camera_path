"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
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
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";
import { bindEditorWindowSession } from "../bind-editor-window-session";
import type { EditorRenderer } from "../editor-window-api";
import { isEditorPoint } from "../is-editor-point";
import { readEditorUserId } from "../read-editor-user-id";

export function EditorWindow({
  requestedRenderer,
  unavailable,
}: {
  requestedRenderer: EditorRenderer;
  unavailable?: string;
}) {
  const projectId = useProjectId();
  const client = useQueryClient();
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

  useLayoutEffect(() => {
    let owner = readEditorUserId(client);
    // Cache transitions are synchronous, including A → B → A before React
    // commits. Close only browser-origin selections at their exact owner.
    return client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[0] !== editorSessionQueryKey[0]) return;
      const next = readEditorUserId(client);
      if (owner === next) return;
      owner = next;
      frameCapture.retireSession();
      const { desktopCommentDraft, mobilePointSelection } = store.getState();
      commentComposer.retireOwner();
      if (desktopCommentDraft?.browserDraft)
        actions.closeDesktopComment(desktopCommentDraft);
      if (
        mobilePointSelection?.kind === "surface" &&
        mobilePointSelection.browserDraft
      )
        actions.closeMobilePoint(mobilePointSelection);
    });
  }, [actions, client, commentComposer, frameCapture, store]);

  useLayoutEffect(
    () =>
      bindEditorWindowSession(
        window,
        {
          projectId,
          requestedRenderer,
          frameCapture,
          getError: () => unavailable,
          canEdit: () =>
            current.current?.authorized === true &&
            current.current.userId === readEditorUserId(client),
          getEditorUserId: () => readEditorUserId(client),
          getSceneEdits: () => sceneEdits.current,
          getAnchorPlacement: () => anchorPlacement.current,
          getOrbitCamera(forWrite) {
            const { camera, playback, tool, sceneReview } = store.getState();
            if (forWrite && sceneReview)
              throw new Error("Exit scene review before setting the camera.");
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
          openCommentDraft(draft, assertWritable) {
            const generation = commentComposer.ownerGeneration;
            const input = draft?.position;
            if (!Array.isArray(input) || input.length !== 3)
              throw new TypeError("Invalid world-space comment position.");
            const position: typeof draft.position = [
              input[0],
              input[1],
              input[2],
            ];
            if (!isEditorPoint(position))
              throw new TypeError("Invalid world-space comment position.");
            const { text, sceneObjectId = null } = draft;
            if (
              text !== undefined &&
              (typeof text !== "string" ||
                text.length > MAX_COMMENT_TEXT_LENGTH)
            )
              throw new TypeError("Invalid initial comment text.");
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
            assertWritable();
            if (generation !== commentComposer.ownerGeneration)
              throw new Error(
                "The editor session for this comment draft is no longer active.",
              );
            const browserDraft = {
              id: crypto.randomUUID(),
              text: text ?? "",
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
            commentComposer.bindDraft(selection, () => {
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
            if ("modelId" in selection) {
              actions.selectMobilePoint(selection);
            } else {
              actions.selectDesktopComment(selection, {
                fromCoordinates: true,
              });
            }
            return () => commentComposer.submit(selection);
          },
        },
        store,
      ),
    [
      actions,
      anchorPlacement,
      canvasSelection,
      client,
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
