import type {
  OrbitCameraPort,
  OrbitCameraPose,
} from "@camera-path/scene-runtime/viewport/orbit-camera-port";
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

interface EditorWindowPorts {
  projectId: string;
  requestedRenderer: EditorRenderer;
  frameCapture: ViewportFrameCapture;
  getError(): string | undefined;
  canEdit(): boolean;
  getOrbitCamera(forWrite: boolean): OrbitCameraPort;
  takeCameraOwnership(): void;
  openCommentDraft(draft: EditorCommentDraft): void;
}

export function createEditorWindowSession(
  target: Pick<Window, "editor">,
  ports: EditorWindowPorts,
) {
  const { projectId, requestedRenderer, frameCapture } = ports;
  const lifetime = new AbortController();
  function assertCurrent() {
    if (lifetime.signal.aborted || target.editor !== api) {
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
    const error = errorFor(frameCapture.readFrame());
    if (error) throw new Error(error);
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
    validateEditorCamera(pose);
    const orbit = ports.getOrbitCamera(true);
    ports.takeCameraOwnership();
    orbit.set(pose);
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
      if (!frameCapture.readFrame()) await nextFrame();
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
    openCommentDraft(draft) {
      assertCurrent();
      if (!ports.canEdit())
        throw new Error("Editor permission is required to draft a comment.");
      assertAvailable();
      if (!frameCapture.readFrame())
        throw new Error("The editor has not presented a frame yet.");
      ports.openCommentDraft(draft);
    },
  });
  target.editor = api;
  return () => {
    lifetime.abort();
    if (target.editor === api) delete target.editor;
  };
}
