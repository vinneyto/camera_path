"use client";

import { useEditorActions } from "@camera-path/actions";
import { useCommentSceneRestore } from "@camera-path/actions/mutations/comment-pins/use-comment-scene-restore";
import {
  ApiError,
  getLatestObservedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { loadCommentSceneAssets } from "@camera-path/api/resources/load-comment-scene-assets";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useCommentSceneCommits } from "@camera-path/api/resources/use-comment-scene-commits";
import { useSceneModels } from "@camera-path/api/resources/use-scene-models";
import { useCommentScenePreview, useProjectId } from "@camera-path/store";
import {
  Button,
  ConfirmationDialog,
  CONTEXT_MENU_Z_INDEX,
} from "@camera-path/ui-kit";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { CommentHistory } from "./comment-history";
import { previewCommentScene } from "./preview-comment-scene";

type Review = { id: string; etag: string };

/** Mount keyed by the active thread and only for the signed-in editor. */
export function SceneCommentHistory({
  disabled,
  ...props
}: Omit<ComponentProps<typeof CommentHistory>, "sceneEntry"> & {
  disabled?: boolean;
}) {
  const { thread } = props;
  const pin = thread.pin.id;
  const owner = useId();
  const projectId = useProjectId();
  const preview = useCommentScenePreview();
  const { showCommentScenePreview, closeCommentScenePreview } =
    useEditorActions();
  const commitsQuery = useCommentSceneCommits(pin);
  const commits =
    commitsQuery.data?.status === 200 && !commitsQuery.isError
      ? commitsQuery.data.data
      : [];
  const scene = useSceneModels(undefined, commits.length > 1);
  const pins = useCommentPins(commits.length > 1);
  const { restore, refresh } = useCommentSceneRestore(pin);
  const [review, setReview] = useState<Review | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [blocked, setBlocked] = useState(false);
  const read = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const restoreButton = useRef<HTMLButtonElement>(null);

  const historyTag = commitsQuery.data?.headers.get("ETag");
  const revision = historyTag && /^"(\d+)"$/.exec(historyTag)?.[1];
  const canonical = scene.data?.data;
  const pinned = pins.data?.status === 200 ? pins.data.data : undefined;
  const etag =
    revision &&
    canonical &&
    pinned &&
    !scene.isError &&
    !pins.isError &&
    historyTag === scene.data?.headers.get("ETag") &&
    historyTag === pins.data?.headers.get("ETag")
      ? historyTag
      : undefined;
  const tip = commits.length - 1;
  const active =
    review !== null &&
    preview?.owner === owner &&
    review.etag === etag &&
    !disabled &&
    commits.some((entry) => entry.id === review.id);
  const index = active
    ? commits.findIndex((entry) => entry.id === review.id)
    : tip;

  useLayoutEffect(
    () => () => {
      read.current?.abort();
      closeCommentScenePreview(owner);
    },
    [closeCommentScenePreview, owner],
  );

  useLayoutEffect(() => {
    if (!active) closeCommentScenePreview(owner);
  }, [active, closeCommentScenePreview, owner]);

  useLayoutEffect(() => () => read.current?.abort(), [etag, disabled]);

  function exit() {
    read.current?.abort();
    closeCommentScenePreview(owner);
    setReview(null);
    setConfirm(false);
    setBlocked(false);
  }

  async function select(target: number) {
    if (
      busy ||
      writing.current ||
      read.current ||
      disabled ||
      target < 0 ||
      target > tip
    )
      return;
    setNotice(undefined);
    setBlocked(false);
    setConfirm(false);
    if (target === tip) {
      exit();
      return;
    }
    if (!etag || !canonical || !pinned) return;
    const request = new AbortController();
    read.current = request;
    setBusy(true);
    try {
      const newer = commits.slice(target + 1);
      const assets = await loadCommentSceneAssets(
        canonical,
        newer,
        request.signal,
      );
      if (request.signal.aborted) return;
      if (Number(revision) < getLatestObservedProjectRevision(projectId)) {
        exit();
        setNotice(
          "The project changed. Review the refreshed scene history before previewing again.",
        );
        await refresh();
        return;
      }
      const id = commits[target].id;
      const objects = previewCommentScene(
        projectId,
        canonical,
        commits,
        id,
        assets,
        pinned.flatMap((item) =>
          item.scene_object_id ? [item.scene_object_id] : [],
        ),
      );
      setReview({ id, etag });
      showCommentScenePreview({ owner, etag, objects });
    } catch (error) {
      if (!request.signal.aborted)
        setNotice(
          `Cannot preview this commit. ${error instanceof Error ? error.message : "Try refreshing scene history."}`,
        );
    } finally {
      if (read.current === request) read.current = null;
      setBusy(false);
    }
  }

  async function confirmRestore() {
    if (!confirm || !active || blocked || busy || writing.current) return;
    writing.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await restore(review.id, review.etag);
      exit();
      await refresh();
      setNotice("Scene restored. The thread’s messages were kept.");
    } catch (error) {
      setConfirm(false);
      if (
        error instanceof ApiError &&
        (error.payload?.code === "revision_conflict" || error.status === 404)
      ) {
        exit();
        setNotice(
          "The project changed. Review the refreshed scene history and confirm the restore again.",
        );
        await refresh();
      } else if (
        error instanceof ApiError &&
        error.payload?.code === "reference_conflict"
      ) {
        setBlocked(true);
        setNotice(
          `Restore blocked. ${error.message} Return to current to resolve the dependency, then preview again.`,
        );
      } else if (error instanceof ApiError && error.status === 422) {
        setBlocked(true);
        setNotice(
          `Restore is invalid. ${error.message} Refresh scene history before trying again.`,
        );
      } else if (error instanceof ApiError && error.status === 403) {
        setBlocked(true);
        setNotice(
          "Restore was denied. Check that you are signed in as an editor with restore permission.",
        );
      } else {
        // A transport failure may hide a successful write. Reconcile; never replay.
        exit();
        setNotice(
          "Could not confirm the restore. Check the refreshed scene history before trying again.",
        );
        await refresh();
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  const showingError =
    commitsQuery.isError && commitsQuery.error.status !== 404;
  const snapshotsDisagree =
    tip > 0 && !etag && !scene.isFetching && !pins.isFetching;
  const canNavigate =
    !disabled &&
    !busy &&
    Boolean(etag) &&
    !commitsQuery.isFetching &&
    !scene.isFetching &&
    !pins.isFetching;
  const messages = new Map(
    thread.messages.map((message) => [message.id, message]),
  );
  const entryByMessage = new Map(
    commits.map((entry, order) => [entry.message_id, order]),
  );
  return (
    <>
      <CommentHistory
        {...props}
        sceneEntry={(messageId) => {
          const order = entryByMessage.get(messageId);
          return order === undefined ? null : (
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="font-medium">Scene commit {order + 1}</span>
              <span className="rounded border px-1 text-muted-foreground">
                Applied
              </span>
              {active && order === index ? (
                <span className="rounded bg-primary px-1 text-primary-foreground">
                  Previewed
                </span>
              ) : order === tip ? (
                <span className="text-muted-foreground">Current</span>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!canNavigate}
                  aria-label={`Preview scene commit ${order + 1}`}
                  onClick={() => void select(order)}
                >
                  Preview
                </Button>
              )}
            </div>
          );
        }}
      />
      {(commits.length > 0 || notice || showingError || review) && (
        <section
          aria-label="Scene commit history"
          className="shrink-0 space-y-1 border-t px-3 py-2 text-xs"
        >
          {active && (
            <p role="status" className="font-medium">
              Previewing scene commit {index + 1} of {commits.length}. No
              changes are saved.
            </p>
          )}
          {tip > 0 && (
            <div className="flex flex-wrap gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label="Previous scene commit"
                disabled={!canNavigate || index <= 0}
                onClick={() => void select(index - 1)}
              >
                Previous
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label="Next scene commit"
                disabled={!canNavigate || !active || index >= tip}
                onClick={() => void select(index + 1)}
              >
                Next
              </Button>
              {active && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      exit();
                      setNotice(undefined);
                    }}
                  >
                    Return to current
                  </Button>
                  <Button
                    ref={restoreButton}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!canNavigate || blocked}
                    onClick={() => setConfirm(true)}
                  >
                    Restore this commit
                  </Button>
                </>
              )}
            </div>
          )}
          {notice && <p role="status">{notice}</p>}
          {review && !active && !notice && (
            <p role="status">
              The scene changed. Review current history before previewing again.
            </p>
          )}
          {(showingError || snapshotsDisagree) && (
            <div className="flex flex-wrap items-center gap-1">
              <p role="status">
                {showingError
                  ? "Could not load scene history."
                  : "Scene history and current scene are not synchronized."}
              </p>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void refresh()}
              >
                Refresh scene history
              </Button>
            </div>
          )}
        </section>
      )}
      <ConfirmationDialog
        open={confirm && active}
        onOpenChange={setConfirm}
        title={`Restore scene commit ${index + 1}?`}
        description="This permanently discards the newer scene commits listed below from this thread. Thread messages will stay. Other threads’ commits are not discarded."
        confirmLabel="Restore and discard"
        pending={busy}
        pendingLabel="Restoring…"
        onConfirm={() => void confirmRestore()}
        returnFocusRef={restoreButton}
        zIndex={CONTEXT_MENU_Z_INDEX + 6}
      >
        <ul className="mt-2 list-disc space-y-1 pl-4 text-xs">
          {active &&
            commits.slice(index + 1).map((entry, offset) => (
              <li key={entry.id} className="wrap-anywhere">
                Commit {index + offset + 2} (revision {entry.published_revision}
                ): {messages.get(entry.message_id)?.text ?? entry.id}
              </li>
            ))}
        </ul>
      </ConfirmationDialog>
    </>
  );
}
