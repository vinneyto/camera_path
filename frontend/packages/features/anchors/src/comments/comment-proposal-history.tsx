"use client";

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { useEditorActions } from "@camera-path/actions";
import { useCommentProposalSceneReview } from "@camera-path/actions/use-comment-proposal-scene-review";
import { useCommentProposalVersions } from "@camera-path/api/resources/use-comment-proposal-versions";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
  useSceneApplyHandoff,
  useSceneProposalApplyRecovery,
  useSceneReviewAvailable,
  useSceneReviewNotice,
} from "@camera-path/store";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import type { CommentThread } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { CommentHistory } from "./comment-history";
import { CommentProposalCard } from "./comment-proposal-card";
import { selectCommentProposalVersion } from "./select-comment-proposal-version";

export function CommentProposalHistory({
  thread,
  selection,
  layout,
  disabled,
  sessionId,
  editFirstNote,
}: {
  thread: CommentThread;
  selection: Extract<DesktopCommentSelection, { kind: "comment" }>;
  layout: "desktop" | "mobile";
  disabled: boolean;
  sessionId: string;
  editFirstNote?: (text: string) => ReactNode;
}) {
  const query = useCommentProposalVersions(selection.id, sessionId, true);
  const actions = useEditorActions();
  const { start, apply, review } = useCommentProposalSceneReview();
  const [explicit, setExplicit] = useState<string>();
  const [closed, setClosed] = useState<string>();
  const [activation, setActivation] = useState(0);
  const canReview = useSceneReviewAvailable();
  const notice = useSceneReviewNotice();
  const recovery = useSceneProposalApplyRecovery();
  const handoff = useSceneApplyHandoff();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const { playing } = usePlaybackState();
  // A failed refetch may still have cached versions. Do not display them when
  // this session no longer has authorized history, or use them to keep a preview.
  const data =
    query.error?.status !== 401 && query.data?.status === 200
      ? query.data.data
      : undefined;
  const links = new Map(
    thread.messages.flatMap(({ id, tool_activity: activity }) =>
      activity?.tool === "create_proposal" && activity.state === "succeeded"
        ? [[id, activity.proposal_version_id] as const]
        : [],
    ),
  );
  const versions = (data?.versions ?? []).filter(
    ({ version_id, message_id }) => links.get(message_id) === version_id,
  );
  const versionsByMessage = new Map(
    versions.map((version) => [version.message_id, version]),
  );
  const latest = versions.at(-1);
  const selected = selectCommentProposalVersion(versions, explicit);
  const selectedId = selected?.version_id;
  const owned =
    selectedId &&
    review?.intent.selection === selection &&
    review.intent.versionId === selectedId
      ? review
      : null;
  const busy = notice?.kind === "pending" || notice?.kind === "uncertain";
  const waitingForReadback = recovery.some(
    (target) =>
      target.pinId === selection.id && target.versionId === selectedId,
  );
  const ownRejection =
    !!selectedId &&
    notice?.kind === "rejected" &&
    notice.pinId === selection.id &&
    notice.versionId === selectedId;
  const previewId =
    selected?.state === "pending" && closed !== selectedId
      ? selectedId
      : undefined;
  const token = selected?.review_token;
  const available =
    canReview &&
    !disabled &&
    !handoff &&
    !playing &&
    cameraMode === "orbit" &&
    activeTool === null;
  // Recover blocked startup without tearing down an already-owned preview.
  const historyBlocksStartup = query.isError && !owned;
  const startPreview = useEffectEvent(() => {
    if (!selected || busy || ownRejection || query.isError) return;
    return start(layout, selection, selected);
  });
  const canonicalRevision = data?.scene_revision;
  useLayoutEffect(() => {
    if (!previewId || !token || !available || historyBlocksStartup) return;
    // Same-version activity/reconnect reads do not replace the presentation.
    return startPreview();
  }, [
    selection,
    previewId,
    token,
    available,
    historyBlocksStartup,
    canonicalRevision,
    activation,
  ]);

  function select(versionId: string | undefined) {
    if (busy) return;
    if (owned) actions.endSceneReview(owned.intent);
    if (ownRejection) actions.dismissSceneReviewNotice();
    setExplicit(versionId);
    setClosed(undefined);
    setActivation((value) => value + 1);
  }

  function close() {
    if (!owned || busy) return;
    actions.endSceneReview(owned.intent);
    setClosed(selectedId);
  }

  const escapePreview = useEffectEvent(close);
  const intent = owned?.intent;
  useEffect(() => {
    if (!intent || busy) return;
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        intent.signal.aborted
      )
        return;
      event.preventDefault();
      escapePreview();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [intent, busy]);

  const after = owned?.after;
  const ready =
    !!after &&
    owned.rendered &&
    available &&
    !busy &&
    !waitingForReadback &&
    !ownRejection &&
    !query.isError &&
    owned.snapshot?.reviewToken === token;
  return (
    <>
      <CommentHistory
        thread={thread}
        compact={layout === "mobile"}
        editFirstNote={editFirstNote}
        renderProposal={(versionId, messageId) => {
          const version = versionsByMessage.get(messageId);
          return version?.version_id === versionId ? (
            <CommentProposalCard
              version={version}
              selected={versionId === selectedId}
              latest={versionId === latest?.version_id}
              disabled={busy || disabled}
              onSelect={() => select(versionId)}
            />
          ) : null;
        }}
      />
      <div className="shrink-0 space-y-1 border-t px-3 py-2 text-xs">
        {query.isError ? (
          <div className="flex items-center gap-2">
            <p role="status">Could not refresh proposal history.</p>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void query.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : !data ? (
          <p role="status">Loading proposal history…</p>
        ) : null}
        {explicit && !selected && !query.isError && data && (
          <p role="status">The selected proposal version is unavailable.</p>
        )}
        {selected && (
          <p role="status" className="text-muted-foreground">
            {owned
              ? owned.snapshot
                ? after
                  ? `Previewing v${selected.number} · not saved`
                  : `Before v${selected.number} · excluding this proposal`
                : `Preparing v${selected.number}…`
              : selected.state === "applied"
                ? `v${selected.number} was applied.`
                : selected.state === "conflict"
                  ? `Conflict: v${selected.number} no longer matches the saved scene.`
                  : `v${selected.number} selected · preview not active`}
          </p>
        )}
        {ownRejection && (
          <p role="alert" className="text-destructive">
            {notice.conflict ? "Conflict: " : ""}
            {notice.text}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {explicit && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy || disabled}
              onClick={() => select(undefined)}
            >
              Follow latest
            </Button>
          )}
          {owned && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={close}
            >
              Close preview
            </Button>
          )}
          {owned && selected && (
            <Button
              type="button"
              size="sm"
              disabled={!ready}
              onClick={() => {
                if (ready && after) void apply(after);
              }}
            >
              Apply v{selected.number}
            </Button>
          )}
        </div>
      </div>
    </>
  );
}
