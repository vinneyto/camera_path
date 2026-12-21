import type {
  OrbitCameraPort,
  OrbitCameraPose,
} from "@camera-path/scene-runtime/viewport/orbit-camera-port";
import type { AnchorPlacementPort } from "@camera-path/scene-runtime/viewport/viewport-anchor-placement";
import type { CanvasSelectionPort } from "@camera-path/scene-runtime/viewport/viewport-canvas-selection";
import type { SceneEditsPort } from "@camera-path/scene-runtime/viewport/viewport-scene-edits";
import type {
  PresentedSceneFrame,
  ViewportFrameCapture,
} from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { DEFAULT_EDITOR_CAMERA } from "./default-editor-camera";
import type {
  EditorCommentDraft,
  EditorFrame,
  EditorRenderer,
  EditorWindowApi,
} from "./editor-window-api";
import { validateEditorCamera } from "./validate-editor-camera";

export interface EditorWindowPorts {
  projectId: string;
  requestedRenderer: EditorRenderer;
  frameCapture: ViewportFrameCapture;
  getError(): string | undefined;
  canEdit(): boolean;
  isCurrent(): boolean;
  getEditorUserId(): string | null;
  getSceneEdits(): SceneEditsPort | null;
  getAnchorPlacement(): AnchorPlacementPort | null;
  getOrbitCamera(forWrite: boolean): OrbitCameraPort;
  getCanvasSelection(): CanvasSelectionPort;
  takeCameraOwnership(): void;
  openCommentDraft(
    draft: EditorCommentDraft,
    assertWritable: () => void,
  ): () => Promise<void>;
}

export function createEditorWindowSession(
  target: Pick<Window, "editor">,
  ports: EditorWindowPorts,
) {
  const { projectId, requestedRenderer, frameCapture } = ports;
  const lifetime = new AbortController();
  function assertCurrent() {
    if (
      lifetime.signal.aborted ||
      target.editor !== api ||
      !ports.isCurrent()
    ) {
      throw new Error("This editor handle is no longer active.");
    }
  }
  function rendererOf(frame: PresentedSceneFrame | undefined) {
    if (!frame) return null;
    return frame.sceneView.ndc_depth === "zero_to_one" ? "webgpu" : "webgl";
  }
  function errorFor(frame: PresentedSceneFrame | undefined) {
    const renderer = rendererOf(frame);
    if (renderer && renderer !== requestedRenderer) {
      return `Expected ${requestedRenderer} but the editor rendered with ${renderer}.`;
    }
    return ports.getError() ?? frameCapture.error;
  }
  function assertAvailable() {
    assertCurrent();
    // Also called by each reviewed mutation's final dispatch guard. A WebGL
    // loss here synchronously revokes this generation before the canvas event.
    frameCapture.checkRenderer();
    assertCurrent();
    const error = errorFor(frameCapture.readFrame());
    if (error) throw new Error(error);
  }
  function assertPresented() {
    assertAvailable();
    if (!frameCapture.readFrame())
      throw new Error("The editor has not presented a frame yet.");
  }
  function describe(frame: PresentedSceneFrame): EditorFrame {
    const renderer = rendererOf(frame)!;
    const error = errorFor(frame);
    if (error) throw new Error(error);
    return { renderer, ...structuredClone(frame) };
  }
  async function nextFrame() {
    assertAvailable();
    try {
      return describe(await frameCapture.waitForFrame(lifetime.signal));
    } finally {
      assertCurrent();
    }
  }
  function setCamera(pose: OrbitCameraPose) {
    assertAvailable();
    const orbit = ports.getOrbitCamera(true);
    const snapshot = validateEditorCamera(pose);
    function assertOwner() {
      assertAvailable();
      if (ports.getOrbitCamera(true) !== orbit)
        throw new Error("The editor camera owner is no longer active.");
      assertCurrent();
    }
    assertOwner();
    orbit.set(snapshot, () => {
      assertOwner();
      ports.takeCameraOwnership();
    });
  }
  function editLifetime<T>(getOwner: () => T | null) {
    assertPresented();
    const user = ports.getEditorUserId();
    if (!user || !ports.canEdit())
      throw new Error("An editor session is required to edit the scene.");
    const owner = getOwner();
    if (!owner)
      throw new Error("Live scene edits are unavailable in this viewport.");
    return {
      owner,
      scope: {
        signal: lifetime.signal,
        assertWritable() {
          assertPresented();
          if (getOwner() !== owner)
            throw new Error("The live scene edit owner is no longer active.");
          if (!ports.canEdit() || ports.getEditorUserId() !== user)
            throw new Error(
              "The editor session for this scene preview is no longer active.",
            );
        },
      },
    };
  }
  const api: EditorWindowApi = Object.freeze<EditorWindowApi>({
    projectId,
    getStatus() {
      assertCurrent();
      const frame = frameCapture.readFrame();
      const error = errorFor(frame) ?? null;
      return {
        requestedRenderer,
        renderer: rendererOf(frame),
        state: error ? "error" : frame ? "ready" : "loading",
        error,
        canEdit: ports.canEdit(),
      };
    },
    getCamera() {
      assertAvailable();
      return ports.getOrbitCamera(false).get();
    },
    setCamera,
    resetCamera: () => setCamera(DEFAULT_EDITOR_CAMERA),
    async ready() {
      assertAvailable();
      const frame = frameCapture.readFrame();
      return frame ? describe(frame) : nextFrame();
    },
    waitForFrame: nextFrame,
    async capture() {
      assertAvailable();
      try {
        const { frame, pixels } = await frameCapture.requestPresentedPixels(
          lifetime.signal,
        );
        assertCurrent();
        const png = pixels.toDataURL("image/png");
        if (!png.startsWith("data:image/png;base64,"))
          throw new Error("The scene frame could not be encoded.");
        return {
          ...describe(frame),
          png,
          pixelWidth: pixels.width,
          pixelHeight: pixels.height,
        };
      } finally {
        assertCurrent();
      }
    },
    pick(point) {
      assertPresented();
      return ports.getCanvasSelection().pick(point);
    },
    selectAt(point) {
      assertPresented();
      return ports.getCanvasSelection().selectAt(point, () => {
        if (!ports.canEdit())
          throw new Error(
            "Editor permission is required to activate an anchor.",
          );
      });
    },
    clearSelection() {
      assertPresented();
      ports.getCanvasSelection().clear();
    },
    openCommentDraft(draft) {
      assertCurrent();
      const user = ports.getEditorUserId();
      if (!user || !ports.canEdit())
        throw new Error("Editor permission is required to draft a comment.");
      assertPresented();
      const assertWritable = () => {
        assertPresented();
        if (!ports.canEdit() || ports.getEditorUserId() !== user)
          throw new Error(
            "The editor session for this comment draft is no longer active.",
          );
      };
      const submit = ports.openCommentDraft(draft, assertWritable);
      return Object.freeze({
        async submit() {
          assertWritable();
          await submit();
        },
      });
    },
    beginPlacement(assetId) {
      const { owner, scope } = editLifetime(ports.getSceneEdits);
      return owner.beginPlacement(assetId, scope);
    },
    beginTransform(placementId) {
      const { owner, scope } = editLifetime(ports.getSceneEdits);
      return owner.beginTransform(placementId, scope);
    },
    beginAnchorPlacement(commentId) {
      const { owner, scope } = editLifetime(ports.getAnchorPlacement);
      return owner.begin(commentId, scope);
    },
  });
  target.editor = api;
  return () => {
    lifetime.abort();
    if (target.editor === api) delete target.editor;
  };
}
