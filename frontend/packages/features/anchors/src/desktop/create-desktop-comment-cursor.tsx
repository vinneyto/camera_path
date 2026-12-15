import { FLOATING_UI_Z_INDEX_MIN } from "@camera-path/ui-kit";
import { MessageSquare } from "lucide-react";
import { createRoot } from "react-dom/client";

export function createDesktopCommentCursor(document: Document) {
  // Use viewport CSS pixels, independent of the scene camera and renderer.
  const element = document.createElement("div");
  element.dataset.commentPlacementCursor = "";
  element.setAttribute("aria-hidden", "true");
  element.hidden = true;
  Object.assign(element.style, {
    position: "fixed",
    pointerEvents: "none",
    transform: "translate(-50%, calc(-100% - 5px))",
    zIndex: FLOATING_UI_Z_INDEX_MIN - 1,
  });
  document.body.append(element);
  const root = createRoot(element);
  root.render(
    <span className="grid size-5 place-items-center rounded-full bg-background text-primary shadow-md">
      <MessageSquare size={14} />
    </span>,
  );
  return {
    move(pointer: PointerEvent | null) {
      element.hidden = !pointer;
      if (!pointer) return;
      element.style.left = `${pointer.clientX}px`;
      element.style.top = `${pointer.clientY}px`;
    },
    dispose() {
      element.remove();
      // A separate DOM root must unmount outside the scene's React commit.
      queueMicrotask(() => root.unmount());
    },
  };
}
