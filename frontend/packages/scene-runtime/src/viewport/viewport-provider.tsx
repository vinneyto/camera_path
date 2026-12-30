"use client";
import { ContextMenu, type ContextMenuPosition } from "@camera-path/ui-kit";
import type { DesktopCommentPanelSide } from "@camera-path/types/editor-state";
import type { Vec3 } from "@camera-path/types/project";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import type { Vector3 } from "three";
import { useOptionalEditorStoreApi } from "@camera-path/store/store-provider";
import { useSceneReview } from "@camera-path/store/use-scene-review";
import { TimelineCommentOffsetsContext } from "./timeline-comment-offsets";
import type { ViewportOffsets } from "./resolve-viewport-offsets";
import { SceneEvents } from "./scene-events";
import { ViewportAnchorPlacement } from "./viewport-anchor-placement";
import { ViewportOrbitCamera } from "./orbit-camera-port";
import { ViewportCanvasSelection } from "./viewport-canvas-selection";
import { ViewportCommentComposer } from "./viewport-comment-composer";
import { ViewportFrameCapture } from "./viewport-frame-capture";
import { ViewportSceneEdits } from "./viewport-scene-edits";
type Items = import("react").ComponentProps<typeof ContextMenu>["items"];
interface ViewportMessage {
  text: string;
  error?: boolean;
  visuallyHidden?: boolean;
  aboveTimeline?: boolean;
}

interface ViewportServices {
  events: SceneEvents;
  frameCapture: ViewportFrameCapture;
  orbitCamera: ViewportOrbitCamera;
  canvasSelection: ViewportCanvasSelection;
  commentComposer: ViewportCommentComposer;
  sceneEdits: ViewportSceneEdits;
  anchorPlacement: ViewportAnchorPlacement;
  setTimelineCommentOffsets: (offsets?: ViewportOffsets) => void;
  setGroupPresentationOffsets: (offsets: GroupPresentationOffsets) => void;
  setPointFrame: (frame: PointFrame | null) => void;
  setDesktopCommentFrame: (frame: DesktopCommentFrame | null) => void;
  openMenu: (items: Items, position: ContextMenuPosition) => void;
  closeMenu: () => void;
  setCursor: (id: string, cursor: string | null) => void;
  setMessage: (id: string, message: ViewportMessage | null) => void;
}
const Context = createContext<ViewportServices | null>(null);
type GroupPresentationOffsets = ReadonlyMap<string, Vector3> | undefined;
const GroupPresentationContext =
  createContext<GroupPresentationOffsets>(undefined);
export interface PointFrame {
  position: Vec3;
  /** Bounds in layout viewport CSS pixels. */
  top: number;
  bottom: number;
  /** Half the visible marker height in CSS pixels, excluding its hit area. */
  markerHalfHeight: number;
  comparison?: "enabled" | "disabled";
}
const PointFrameContext = createContext<PointFrame | null>(null);
export interface DesktopCommentFrame {
  position: Vec3;
  side: DesktopCommentPanelSide;
  /** Panel bounds and marker extent in layout viewport CSS pixels. */
  left: number;
  right: number;
  top: number;
  bottom: number;
  markerHalfExtent: number;
}
const DesktopCommentFrameContext = createContext<DesktopCommentFrame | null>(
  null,
);
export function ViewportProvider({ children }: { children: ReactNode }) {
  const store = useOptionalEditorStoreApi();
  const review = useSceneReview();
  const [events] = useState(() => new SceneEvents());
  const [offsets, setGroupPresentationOffsets] =
    useState<GroupPresentationOffsets>();
  const [timelineCommentOffsets, setTimelineCommentOffsets] =
    useState<ViewportOffsets>();
  const [pointFrame, setPointFrame] = useState<PointFrame | null>(null);
  const [desktopCommentFrame, setDesktopCommentFrame] =
    useState<DesktopCommentFrame | null>(null);
  const [cursors, setCursors] = useState<Record<string, string>>({});
  const cursor = Object.values(cursors).at(-1);
  useEffect(() => {
    if (!cursor) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = cursor;
    return () => {
      document.body.style.cursor = previous;
    };
  }, [cursor]);
  const [menu, setMenu] = useState<{
    items: Items;
    position: ContextMenuPosition;
  } | null>(null);
  useLayoutEffect(
    () =>
      store?.subscribe((state, previous) => {
        if (state.sceneWriteEpoch !== previous.sceneWriteEpoch) setMenu(null);
      }),
    [store],
  );
  const [messages, setMessages] = useState<Record<string, ViewportMessage>>({});
  // Imperative services are stable so a scope cleanup can safely release its messages/menu.
  const [services] = useState<ViewportServices>(() => ({
    events,
    frameCapture: new ViewportFrameCapture(),
    orbitCamera: new ViewportOrbitCamera(),
    canvasSelection: new ViewportCanvasSelection(),
    commentComposer: new ViewportCommentComposer(),
    sceneEdits: new ViewportSceneEdits(),
    anchorPlacement: new ViewportAnchorPlacement(),
    setGroupPresentationOffsets,
    setTimelineCommentOffsets,
    setPointFrame,
    setDesktopCommentFrame,
    openMenu: (items, position) => {
      const state = store?.getState();
      if (state?.sceneReview) return;
      const epoch = state?.sceneWriteEpoch;
      setMenu({
        position,
        items: items.map((item) => ({
          ...item,
          onSelect: () => {
            const current = store?.getState();
            if (!current?.sceneReview && current?.sceneWriteEpoch === epoch)
              item.onSelect();
          },
        })),
      });
    },
    closeMenu: () => setMenu(null),
    setCursor: (id, cursor) =>
      setCursors((previous) => {
        if (previous[id] === cursor || (!cursor && !(id in previous)))
          return previous;
        const next = { ...previous };
        if (cursor) next[id] = cursor;
        else delete next[id];
        return next;
      }),
    setMessage: (id, message) =>
      setMessages((previous) => {
        const next = { ...previous };
        if (message) next[id] = message;
        else delete next[id];
        return next;
      }),
  }));
  return (
    <Context.Provider value={services}>
      <PointFrameContext.Provider value={pointFrame}>
        <DesktopCommentFrameContext.Provider value={desktopCommentFrame}>
          <GroupPresentationContext.Provider value={offsets}>
            <TimelineCommentOffsetsContext.Provider
              value={timelineCommentOffsets}
            >
              {children}
            </TimelineCommentOffsetsContext.Provider>
          </GroupPresentationContext.Provider>
        </DesktopCommentFrameContext.Provider>
      </PointFrameContext.Provider>
      <div className="pointer-events-none absolute bottom-3 left-3 z-10 space-y-1">
        {Object.entries(messages).map(([id, message]) => (
          <p
            key={id}
            role={message.error ? "alert" : "status"}
            style={
              message.aboveTimeline
                ? { marginBottom: "var(--project-bottom-overlay, 0px)" }
                : undefined
            }
            className={
              message.visuallyHidden
                ? "sr-only"
                : "rounded bg-background/90 px-2 py-1 text-xs"
            }
          >
            {message.text}
          </p>
        ))}
      </div>
      <ContextMenu
        items={menu?.items ?? []}
        position={review ? null : (menu?.position ?? null)}
        onClose={services.closeMenu}
      />
    </Context.Provider>
  );
}
export function useViewportServices() {
  const value = useContext(Context);
  if (!value) throw Error("ViewportProvider is required");
  return value;
}
export function usePointFrame() {
  return useContext(PointFrameContext);
}
export function useGroupPresentationOffsets() {
  return useContext(GroupPresentationContext);
}
export function useDesktopCommentFrame() {
  return useContext(DesktopCommentFrameContext);
}
