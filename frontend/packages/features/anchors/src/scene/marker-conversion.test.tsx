// @vitest-environment happy-dom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { PerspectiveCamera, Vector3 } from "three";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentPin } from "@camera-path/types/api";
import type { Anchor } from "@camera-path/types/project";
import { AnchorsScene } from "./scene";

const fixtures = vi.hoisted(() => ({
  anchors: [] as Anchor[],
  pins: [] as CommentPin[],
  revision: 1,
  mobile: false,
  state: {} as Record<string, unknown>,
  mutateAsync: vi.fn(),
  setActiveTool: vi.fn(),
  closeDeletedDesktopComment: vi.fn(),
  activate: vi.fn(),
  hoverObject: vi.fn(),
  invalidate: vi.fn(),
  viewport: {
    events: { emit: vi.fn() },
    setMessage: vi.fn(),
    openMenu: vi.fn(),
  },
  services: { backend: { invalidate: vi.fn() } },
}));

vi.mock("@react-three/fiber", () => ({
  useThree: (select: (state: unknown) => unknown) => select(fixtures.state),
}));
vi.mock("@react-three/drei", () => ({
  Html: ({ children }: PropsWithChildren) => <>{children}</>,
}));
vi.mock("@camera-path/actions", () => ({
  useEditorActions: () => ({
    setActiveTool: fixtures.setActiveTool,
    closeDeletedDesktopComment: fixtures.closeDeletedDesktopComment,
    selectSceneTarget: fixtures.activate,
    selectMobilePoint: fixtures.activate,
    referenceChatObject: fixtures.activate,
    hoverObject: fixtures.hoverObject,
  }),
  useConvertSceneMarker: () => ({ mutateAsync: fixtures.mutateAsync }),
  useDeleteAnchorMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => ({ cameraMode: "orbit" }),
  usePlaybackState: () => ({ playing: false }),
  useEditorTool: () => ({ activeTool: null }),
  useDesktopCommentSelection: () => null,
  usePresentedMobilePoint: () => null,
  useMobilePointSelection: () => null,
  usePendingScenePreview: () => null,
  useSceneInteraction: () => ({ hoveredObjectId: null }),
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
vi.mock("@camera-path/api/resources", () => ({
  useAnchors: () => ({
    data: {
      status: 200,
      data: fixtures.anchors,
      headers: new Headers({ ETag: `"${fixtures.revision}"` }),
    },
  }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({
    data: {
      status: 200,
      data: fixtures.pins,
      headers: new Headers({ ETag: `"${fixtures.revision}"` }),
    },
  }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => fixtures.mobile,
}));
vi.mock("@camera-path/scene-runtime/viewport/viewport-provider", () => ({
  useViewportServices: () => fixtures.viewport,
  useGroupPresentationOffsets: () => undefined,
}));
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => ({
  useSceneServices: () => fixtures.services,
}));
vi.mock("@camera-path/scene-runtime/interaction/scene-object", () => ({
  SceneObject: ({
    children,
  }: {
    children: (state: {
      hovered: boolean;
      selected: boolean;
    }) => React.ReactNode;
  }) => children({ hovered: false, selected: false }),
}));
vi.mock("@camera-path/scene-runtime/three/surface-target-ring", () => ({
  SurfaceTargetRing: () => null,
}));
vi.mock("./anchor-selection-collider", () => ({
  AnchorSelectionCollider: () => null,
}));
vi.mock("../ports/use-generating-anchors", () => ({
  useGeneratingAnchors: () => new Set(),
}));
vi.mock("../ui/anchor-tool-shortcut", () => ({
  AnchorToolShortcut: () => null,
}));
vi.mock("../desktop/use-desktop-comment-placement", () => ({
  useDesktopCommentPlacement: () => null,
}));
vi.mock("../mobile/use-mobile-point-gesture", () => ({
  useMobilePointGesture: () => {},
}));

const pin: CommentPin = {
  id: "marker",
  position: [0, 0, 0],
  text: "Marker",
  status: "not_in_progress",
  scene_object_id: null,
};
const anchor: Anchor = {
  id: pin.id,
  label: "Marker",
  surface_position: pin.position,
  surface_normal: [0, 1, 0],
  lift: 1,
  lift_axis: "world_up",
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function setup(source: "comment" | "anchor", mobile: boolean) {
  fixtures.anchors = source === "anchor" ? [anchor] : [];
  fixtures.pins = source === "comment" ? [pin] : [];
  fixtures.mobile = mobile;
  fixtures.revision = 1;
  const camera = new PerspectiveCamera(55, 4 / 3, 0.1, 100);
  camera.position.set(0, 0, 6);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  fixtures.state = {
    camera,
    gl: { domElement: canvas },
    invalidate: fixtures.invalidate,
  };
  const confirmation = Promise.withResolvers<void>();
  fixtures.mutateAsync.mockReturnValue(confirmation.promise);
  const scene = render(<AnchorsScene />);
  const button = screen.getByRole("button", {
    name: source === "comment" ? "Open comment: Marker" : "Anchor: Marker",
  });
  button.setPointerCapture = vi.fn();
  button.releasePointerCapture = vi.fn();
  button.hasPointerCapture = vi.fn(() => true);
  function point(height: number) {
    const p = new Vector3(0, height, 0).project(camera);
    return { clientX: (p.x + 1) * 400, clientY: (1 - p.y) * 300 };
  }
  function send(type: string, height: number) {
    act(() =>
      button.dispatchEvent(
        new PointerEvent(type, {
          ...point(height),
          pointerId: 1,
          isPrimary: true,
          button: 0,
          pointerType: mobile ? "touch" : "mouse",
          bubbles: true,
        }),
      ),
    );
  }
  const glyphs = () => scene.container.querySelectorAll("[data-marker-glyph]");
  return { button, scene, send, glyphs, confirmation };
}

it.each([
  ["comment", false],
  ["comment", true],
  ["anchor", false],
  ["anchor", true],
] as const)(
  "keeps one %s conversion visible through delayed response (mobile=%s)",
  async (source, mobile) => {
    const { scene, send, glyphs, confirmation } = setup(source, mobile);
    const start = source === "comment" ? 0 : 1;
    const end = source === "comment" ? 1 : 0;
    const destination = source === "comment" ? "anchor" : "comment";
    expect(glyphs()).toHaveLength(1);
    const original = glyphs()[0];
    send("pointerdown", start);
    expect(original.getAttribute("data-marker-glyph")).toBe(source);
    send("pointermove", end);
    expect(glyphs()[0]).toBe(original);
    expect(original.getAttribute("data-marker-glyph")).toBe(destination);
    expect(fixtures.mutateAsync).not.toHaveBeenCalled();
    send("pointerup", end);
    expect(fixtures.mutateAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        request: expect.objectContaining({ marker_id: pin.id, destination }),
      }),
    );
    expect(glyphs()[0]).toBe(original);
    expect(original.getAttribute("data-marker-glyph")).toBe(destination);
    // Source disappears from its list before the response's destination arrives.
    fixtures.anchors = [];
    fixtures.pins = [];
    scene.rerender(<AnchorsScene />);
    expect(glyphs()).toHaveLength(1);
    expect(glyphs()[0]).toBe(original);
    // Destination now arrives, while the mutation is still awaiting reconciliation.
    if (destination === "anchor") fixtures.anchors = [anchor];
    else fixtures.pins = [pin];
    fixtures.revision++;
    scene.rerender(<AnchorsScene />);
    expect(glyphs()).toHaveLength(1);
    expect(glyphs()[0]).toBe(original);
    await act(async () => confirmation.resolve());
    await waitFor(() => {
      expect(glyphs()).toHaveLength(1);
      expect(glyphs()[0].getAttribute("data-marker-glyph")).toBe(destination);
      expect(glyphs()[0]).not.toBe(original);
    });
  },
);

it("retains normal click and cancel behavior without a conversion", () => {
  const { button, send, glyphs } = setup("comment", false);
  send("pointerdown", 0);
  send("pointerup", 0);
  fireEvent.click(button);
  expect(fixtures.activate).toHaveBeenCalledOnce();
  send("pointerdown", 0);
  send("pointermove", 1);
  send("pointercancel", 1);
  expect(glyphs()[0].getAttribute("data-marker-glyph")).toBe("comment");
  expect(fixtures.mutateAsync).not.toHaveBeenCalled();
});
