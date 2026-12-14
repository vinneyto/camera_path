"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useDesktopCommentSelection } from "@camera-path/store";
import { useEffect } from "react";
import { MOBILE_POINT_MARKER_SIZE } from "../constants";
import { DesktopCommentPanel } from "./desktop-comment-panel";
import { DesktopCommentThread } from "./desktop-comment-thread";

export function DesktopCommentOverlay() {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const selection = useDesktopCommentSelection();
  const { closeDesktopComment, completeDesktopComment } = useEditorActions();
  const pins = useCommentPins(!mobile && selection?.kind === "comment");
  const available = !mobile && (selection?.kind !== "surface" || canEdit);
  useEffect(() => {
    if (!available && selection) closeDesktopComment(selection);
  }, [available, closeDesktopComment, selection]);
  if (!available || !selection) return null;

  const draft = selection.kind === "surface" ? selection : null;
  const pin =
    selection.kind === "comment" && pins.data?.status === 200
      ? pins.data.data.find((item) => item.id === selection.id)
      : undefined;
  return (
    <DesktopCommentPanel
      title={draft ? "New comment" : "Comment thread"}
      position={draft?.hit.position ?? pin?.position}
      markerHalfExtent={MOBILE_POINT_MARKER_SIZE[selection.kind] / 2}
      onClose={() => closeDesktopComment(selection)}
    >
      <DesktopCommentThread
        key={
          selection.kind === "comment"
            ? `pin:${selection.id}:${canEdit}`
            : `draft:${selection.hit.position.join(",")}`
        }
        selection={selection}
        pin={pin}
        canEdit={canEdit}
        onPinCreated={(id) => {
          if (draft) completeDesktopComment(draft, id);
        }}
      />
    </DesktopCommentPanel>
  );
}
