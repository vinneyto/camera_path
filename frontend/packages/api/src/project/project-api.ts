import * as api from "@camera-path/api/client/generated/client";
import { DEFAULT_PROJECT_DURATION_SECONDS } from "@camera-path/types/timeline-views";
import { PROJECT_DUPLICATE_SESSION_HEADER } from "@camera-path/api/identity/project-duplicate-session";
import { readProjectTimelineCapability } from "./read-project-timeline-capability";
import {
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import type {
  AnchorCreate,
  AnchorUpdate,
  CameraOrientation,
  CameraOrientationKeyframeCreate,
  CameraOrientationKeyframeUpdate,
  ChatResponse,
  ChatMessage,
  DepthOfFieldKeyframeCreate,
  DepthOfFieldKeyframeUpdate,
} from "@camera-path/types/api";

// The generated client owns all HTTP paths and payloads. These small wrappers expose
// successful response bodies to the editor's existing feature hooks.
export const projectApi = {
  create: async (name: string) => {
    const supported = await readProjectTimelineCapability();
    const response = await api.createProject({
      name,
      ...(supported && {
        timeline_duration_seconds: DEFAULT_PROJECT_DURATION_SECONDS,
      }),
    });
    if (response.status !== 201) throw new Error("Could not create project");
    rememberProjectRevision(response.data.id, response.data.revision);
    return response.data;
  },
  duplicate: async ({
    projectId,
    revision,
    requestId,
    sessionId,
  }: {
    projectId: string;
    revision: number;
    requestId: string;
    sessionId: string;
  }) => {
    const response = await api.duplicateProject(
      encodeURIComponent(projectId),
      { request_id: requestId },
      {
        headers: {
          "If-Match": `"${revision}"`,
          [PROJECT_DUPLICATE_SESSION_HEADER]: sessionId,
        },
      },
    );
    if (response.status !== 201) throw new Error("Could not duplicate project");
    // The active action owner accepts this receipt before publishing it.
    return response.data;
  },
  delete: async (id: string) => {
    await api.deleteProject(id);
    forgetProjectRevision(id);
  },
  addAnchor: async (id: string, anchor: AnchorCreate) =>
    (await api.createAnchor(id, anchor)).data,
  updateAnchor: async (id: string, anchorId: string, anchor: AnchorUpdate) =>
    (await api.updateAnchor(id, anchorId, anchor)).data,
  deleteAnchor: async (id: string, anchorId: string) => {
    await api.deleteAnchor(id, anchorId);
  },
  deleteSpeedKeyframe: async (id: string, keyframeId: string) => {
    await api.deleteSpeedKeyframe(id, keyframeId);
  },
  deleteCameraKeyframe: async (id: string, keyframeId: string) => {
    await api.deleteCameraAimKeyframe(id, keyframeId);
  },
  updateDefaultCameraOrientation: async (
    id: string,
    orientation: CameraOrientation,
  ) => (await api.updateCameraOrientation(id, orientation)).data,
  addCameraOrientationKeyframe: async (
    id: string,
    keyframe: CameraOrientationKeyframeCreate,
  ) => (await api.createCameraOrientationKeyframe(id, keyframe)).data,
  updateCameraOrientationKeyframe: async (
    id: string,
    keyframeId: string,
    keyframe: CameraOrientationKeyframeUpdate,
  ) =>
    (await api.updateCameraOrientationKeyframe(id, keyframeId, keyframe)).data,
  deleteCameraOrientationKeyframe: async (id: string, keyframeId: string) => {
    await api.deleteCameraOrientationKeyframe(id, keyframeId);
  },
  addDepthOfFieldKeyframe: async (
    id: string,
    keyframe: DepthOfFieldKeyframeCreate,
  ) => (await api.createDepthOfFieldKeyframe(id, keyframe)).data,
  updateDepthOfFieldKeyframe: async (
    id: string,
    keyframeId: string,
    keyframe: DepthOfFieldKeyframeUpdate,
  ) => (await api.updateDepthOfFieldKeyframe(id, keyframeId, keyframe)).data,
  deleteDepthOfFieldKeyframe: async (id: string, keyframeId: string) => {
    await api.deleteDepthOfFieldKeyframe(id, keyframeId);
  },
  clearTrajectory: async (id: string) => {
    await api.clearTrajectory(id);
  },
  saveUserMessage: async (
    id: string,
    messageId: string,
    message: string,
    context: Partial<ChatMessage> = {},
  ) =>
    (await api.saveUserChatMessage(id, { id: messageId, message, ...context }))
      .data,
  chat: async (
    id: string,
    messageId: string,
    message: string,
    context: Partial<ChatMessage> = {},
  ): Promise<ChatResponse> => {
    const response = await api.createChatMessage(id, {
      id: messageId,
      message,
      ...context,
    });
    if (response.status !== 200) throw new Error("Could not send message");
    return response.data;
  },
};
