"use client";

import { useEditorActions } from "@camera-path/actions";
import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import { SceneWriteRetiredError } from "@camera-path/actions/use-scene-write-mutation";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { getCommentThreadCreateReceipt } from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
  ProjectRevisionUnavailableError,
} from "@camera-path/api/client/orval-fetch";
import {
  REVIEWED_COMMENT_SESSION_HEADER,
  REVIEWED_COMMENT_SESSION_UNVERIFIED,
} from "@camera-path/api/identity/reviewed-comment-session";
import { useEditorSessionCache } from "@camera-path/api/identity/use-editor-session-cache";
import { useProjectId } from "@camera-path/store";
import type {
  CommentAnnotationCreate,
  CommentFileUpload,
  CommentPin,
  CommentProjectLink,
  SessionResponse,
} from "@camera-path/types/api";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type DesktopCommentSelection,
  type MobilePointSelection,
} from "@camera-path/types/editor-state";
import { useLayoutEffect, useRef, useState } from "react";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  COMMENT_SEND_ERRORS,
  MAX_COMMENT_REQUEST_BYTES,
} from "./comment-file-limits";
import type { CommentScreenshotDraft } from "./use-comment-annotation";
import type { CommentFileDraft } from "./use-comment-file-draft";

type Submission = Parameters<
  ReturnType<typeof useSubmitCommentThreadMessage>["submit"]
>[0];

type Target = DesktopCommentSelection | MobilePointSelection;
export type EditedGroupDraft = {
  text: string;
  files?: CommentFileDraft;
  screenshot?: CommentScreenshotDraft;
  projectLink?: CommentProjectLink;
};
type GroupDraftVersions = {
  textVersion: symbol;
  projectLinkVersion: symbol;
};
export type SavedGroupContent = Partial<GroupDraftVersions> & {
  body: Pick<
    Submission["body"],
    "annotation" | "file_attachments" | "linked_project_id"
  >;
};
type RecoveryCopy = {
  id: string;
  text: string;
  wasSaved?: boolean;
  attachments?: readonly CommentFileUpload[];
  editedDraft?: EditedGroupDraft;
};
type CommentDraft<T extends Target> = {
  selection: T;
  draftVersion: symbol;
};
export type CommentAttempt<T extends Target = Target> = CommentDraft<T> & {
  submission: Submission;
  pending: boolean;
  assertDispatch?: () => void;
  groupContact?: {
    ownsSelection: () => boolean;
    isCurrent: () => boolean;
  };
  groupDraftVersions?: GroupDraftVersions;
  savedGroupPinId?: string;
  receiptCheck?: "checking" | "absent" | "stale" | "unavailable";
  retired?: boolean;
  unavailableLink?: true;
};

export type CommentSubmission<T extends Target> = ReturnType<
  typeof useCommentSubmission<T>
>;
export type CommentLinkEdit = {
  text: string;
  projectId?: string;
  assertOpen: () => void;
};

type GroupReceiptBoundary = {
  sessionId: string | undefined;
  revision: number;
};

export function useCommentSubmission<T extends Target>(
  owner: string | null,
  layout: "desktop" | "mobile",
  onCreate: (
    selection: T,
    pin: CommentPin,
    completion: {
      annotated: boolean;
      preserveDraft: boolean;
      editorGeneration: number;
    },
  ) => void,
  onRetire: (selection: T) => void,
) {
  const projectId = useProjectId();
  const sessionCache = useEditorSessionCache();
  const mutation = useSubmitCommentThreadMessage();
  const { observeCommentSelection, isCommentPreviewHitCurrent } =
    useEditorActions();
  const allowed = useSceneWriteGuard();
  const { frameCapture, commentComposer } = useViewportServices();
  // The overlay outlives the keyed composer. Keep just one unresolved write
  // there. Retired attempts keep local content, never a replayable placement.
  const [attempt, setAttempt] = useState<CommentAttempt<T>>();
  const [recovered, setRecovered] = useState<CommentAttempt<T>>();
  const [deletedPin, setDeletedPin] = useState(false);
  const [confirmedGroupSave, setConfirmedGroupSave] = useState(false);
  const [recoveryCopies, setRecoveryCopies] = useState<RecoveryCopy[]>([]);
  const current = useRef<CommentAttempt<T> | undefined>(undefined);
  const currentReview = useRef<CommentAttempt<T> | undefined>(undefined);
  const conflict = useRef<CommentAttempt<T> | undefined>(undefined);
  const composer = useRef<{
    selection: T;
    isCurrent: (version: symbol) => boolean;
    textVersion: () => symbol;
    projectLinkVersion: () => symbol;
    complete: (
      version: symbol | undefined,
      deleted: boolean,
      savedGroup?: SavedGroupContent,
    ) => boolean;
    // undefined means an attachment is still being prepared; null is empty.
    snapshot: () => EditedGroupDraft | null | undefined;
    restore: (draft: EditedGroupDraft) => boolean;
  }>(undefined);
  const selectionLifetime = useRef<{ selection: Target | null }>(undefined);
  useLayoutEffect(
    () =>
      observeCommentSelection(layout, (selection) => {
        // Observe every transition, including close/reopen of the same selection
        // object in a batch that won't unmount the React composer.
        selectionLifetime.current = { selection };
        const previous = current.current;
        if (
          previous?.groupContact &&
          !previous.pending &&
          !previous.retired &&
          !previous.groupContact.ownsSelection() &&
          previous.receiptCheck !== "checking"
        ) {
          const retired = { ...previous, retired: true };
          current.current = retired;
          setAttempt(retired);
        }
      }),
    [layout, observeCommentSelection],
  );
  // Keep the repair editor mounted during its explicit Send, including on
  // definitive failures that leave its current edits available for another Send.
  const review = attempt && !recovered?.unavailableLink ? undefined : recovered;
  const retiredDrafts = useRef(new WeakSet<T>());
  useLayoutEffect(
    () =>
      commentComposer.observeOwnerRetirement(() => {
        // Forget browser-origin text and callbacks even if React never renders
        // the intervening owner. Do not retry or undo an already dispatched POST.
        const draft = current.current?.selection;
        if (draft?.kind === "surface" && draft.browserDraft) {
          current.current = undefined;
          setAttempt(undefined);
        }
        const stale = conflict.current?.selection;
        if (stale?.kind === "surface" && stale.browserDraft)
          conflict.current = undefined;
        setRecoveryCopies((copies) => (copies.length ? [] : copies));
      }),
    [commentComposer],
  );
  useOnSceneWriteRetirement(() => {
    conflict.current = undefined;
    const previous = current.current;
    if (previous?.assertDispatch && !previous.pending && !previous.retired)
      track({ ...previous, retired: true });
  });
  const [scope, setScope] = useState({
    owner,
    projectId,
    commentComposer,
    sessionCache,
    generation: 0,
  });
  if (
    scope.owner !== owner ||
    scope.projectId !== projectId ||
    scope.commentComposer !== commentComposer ||
    scope.sessionCache !== sessionCache
  ) {
    setScope({
      owner,
      projectId,
      commentComposer,
      sessionCache,
      generation: scope.generation + 1,
    });
    setAttempt(undefined);
    setRecovered(undefined);
    setDeletedPin(false);
    setConfirmedGroupSave(false);
    setRecoveryCopies([]);
  }
  const activeScope = useRef<{
    scope: typeof scope;
    session: SessionResponse | undefined;
  } | null>(null);
  useLayoutEffect(() => {
    activeScope.current = { scope, session: sessionCache.read() };
    function retire() {
      activeScope.current = null;
      current.current = undefined;
      currentReview.current = undefined;
      conflict.current = undefined;
    }
    const unsubscribe = sessionCache.subscribe(() => {
      const previous = activeScope.current;
      if (!previous) return;
      const session = sessionCache.read();
      if (previous.session === session) return;
      if (previous.session?.user_id === session?.user_id) {
        // A metadata refresh doesn't discard this editor's draft, but an
        // already queued reviewed write cannot adopt a new session stamp.
        activeScope.current = { scope, session };
        return;
      }
      // Revoke and drop private payloads synchronously, including transitions
      // which React batches without ever mounting the intervening editor.
      retire();
      setScope((previous) => ({
        ...previous,
        generation: previous.generation + 1,
      }));
      setAttempt(undefined);
      setRecovered(undefined);
      setDeletedPin(false);
      setConfirmedGroupSave(false);
      setRecoveryCopies([]);
    });
    return () => {
      unsubscribe();
      retire();
    };
  }, [sessionCache, scope]);

  function ownsScope() {
    const lifetime = activeScope.current;
    return (
      lifetime?.scope === scope &&
      lifetime.session !== undefined &&
      lifetime.session.user_id === owner &&
      lifetime.session.user_id === sessionCache.read()?.user_id
    );
  }

  function track(next: CommentAttempt<T> | undefined) {
    current.current = next;
    setAttempt(next);
  }

  function groupReceiptBoundary(): GroupReceiptBoundary {
    return {
      sessionId: activeScope.current?.session?.session_id,
      revision: getLatestObservedProjectRevision(projectId),
    };
  }

  function finishGroupSave(
    source: CommentAttempt<T>,
    boundary: GroupReceiptBoundary,
    pin: CommentPin,
    headers: Headers,
  ) {
    const revision = Number(/^"(\d+)"$/.exec(headers.get("ETag") ?? "")?.[1]);
    if (
      current.current !== source ||
      !ownsScope() ||
      !allowed() ||
      !boundary.sessionId ||
      sessionCache.read()?.session_id !== boundary.sessionId ||
      !source.groupContact ||
      typeof pin?.id !== "string" ||
      !pin.id ||
      (source.savedGroupPinId !== undefined &&
        source.savedGroupPinId !== pin.id) ||
      !Number.isSafeInteger(revision) ||
      revision <
        Math.max(boundary.revision, getLatestObservedProjectRevision(projectId))
    )
      return false;

    // Both POST and GET prove the pin at their own ETag, not at delivery.
    track(undefined);
    const active = composer.current;
    if (
      source.groupContact.ownsSelection() &&
      active?.selection === source.selection
    ) {
      onCreate(source.selection, pin, {
        annotated: Boolean(source.submission.body.annotation),
        preserveDraft: active.complete(source.draftVersion, false, {
          body: source.submission.body,
          ...source.groupDraftVersions,
        }),
        editorGeneration: scope.generation,
      });
    } else {
      setConfirmedGroupSave(true);
    }
    return true;
  }

  function trackReview(next: CommentAttempt<T> | undefined) {
    currentReview.current = next;
    setRecovered(next);
  }

  function targets(previous: CommentAttempt<T>, selection: T) {
    return previous.selection.kind === "comment" && selection.kind === "comment"
      ? previous.selection.id === selection.id
      : previous.selection === selection;
  }

  function matches(previous: CommentAttempt<T>, selection: T, text: string) {
    return (
      targets(previous, selection) && previous.submission.body.text === text
    );
  }

  async function send(
    draft: CommentDraft<T> & Pick<CommentAttempt<T>, "groupDraftVersions">,
    submission: Submission,
    replay: boolean,
    reviewedScope?: NonNullable<typeof activeScope.current>,
    assertRepairOpen?: () => void,
  ) {
    if (!allowed() || !ownsScope()) return "blocked";
    const { selection, draftVersion } = draft;
    const previous = current.current;
    const preview =
      selection.kind === "surface" ? selection.hit.preview : undefined;
    if (preview && !isCommentPreviewHitCurrent(preview)) {
      if (replay && previous && !previous.retired)
        track({ ...previous, retired: true });
      return "preview-unavailable";
    }
    const ordinary = !replay && !reviewedScope;
    const initiatingSelection = selectionLifetime.current;
    const placement =
      selection.kind === "surface" && selection.placementCurrent;
    function ownsSelection() {
      return (
        initiatingSelection?.selection === selection &&
        selectionLifetime.current === initiatingSelection
      );
    }
    const groupContact = replay
      ? previous?.groupContact
      : placement
        ? {
            ownsSelection,
            isCurrent: () => ownsSelection() && placement(),
          }
        : undefined;
    function ownsOrdinaryDraft() {
      const active = composer.current;
      return (
        ownsSelection() &&
        active?.selection === selection &&
        active.isCurrent(draftVersion)
      );
    }
    if (ordinary && !ownsOrdinaryDraft()) return "blocked";
    if (replay && previous?.receiptCheck === "checking") return "blocked";
    if (groupContact && (previous?.retired || !groupContact.isCurrent())) {
      if (replay && previous) track({ ...previous, retired: true });
      return "surface-changed";
    }
    const retiredContact = new Error("Group comment contact retired");
    let assertDispatch = replay ? previous?.assertDispatch : undefined;
    if (selection.kind === "surface" && (selection.browserDraft || preview)) {
      try {
        // Never acquire new dispatch authority for an ambiguous placement write.
        if (replay) {
          if (!previous || previous.retired || !assertDispatch)
            return "blocked";
          assertDispatch();
        } else {
          const assertBrowser = selection.browserDraft
            ? commentComposer.captureDraftDispatch(selection)
            : undefined;
          assertDispatch = () => {
            assertBrowser?.();
            if (preview && !isCommentPreviewHitCurrent(preview))
              throw new Error(COMMENT_SEND_ERRORS["preview-unavailable"]);
          };
        }
      } catch (cause) {
        if (replay && previous) {
          if (current.current === previous)
            track({ ...previous, retired: true });
          return "blocked";
        }
        throw new CommentDispatchBlockedError(
          cause instanceof Error
            ? cause.message
            : "This comment draft is no longer active.",
          { cause },
        );
      }
    }
    setDeletedPin(false);
    setConfirmedGroupSave(false);
    // Only ordinary Send captures live composer versions. Retry and review
    // submit from a separate snapshot and cannot claim later text or links.
    const active = composer.current;
    const groupDraftVersions = !groupContact
      ? undefined
      : !ordinary
        ? draft.groupDraftVersions
        : active && {
            textVersion: active.textVersion(),
            projectLinkVersion: active.projectLinkVersion(),
          };
    const pending = {
      selection,
      submission,
      draftVersion,
      pending: true,
      assertDispatch,
      groupContact,
      groupDraftVersions,
    };
    function completeDraft(deleted: boolean) {
      const active = composer.current;
      // The token is unique to the mounted ordinary draft and edit version;
      // the selection fence also keeps a placement handoff on its exact hit.
      return active?.selection === selection
        ? active.complete(draftVersion, deleted)
        : false;
    }
    function completeDeletedDraft() {
      const { annotation, file_attachments, linked_project_id } =
        submission.body;
      if (!annotation && !file_attachments?.length && !linked_project_id)
        completeDraft(true);
    }
    let groupBoundary: GroupReceiptBoundary | undefined;
    track(pending);
    try {
      function beforeDispatch() {
        if (groupContact && !groupContact.isCurrent()) throw retiredContact;
        assertDispatch?.();
        assertRepairOpen?.();
        if (
          !ownsScope() ||
          (submission.reviewedSessionId !== undefined &&
            sessionCache.read()?.session_id !== submission.reviewedSessionId) ||
          (reviewedScope &&
            (activeScope.current !== reviewedScope ||
              sessionCache.read() !== reviewedScope.session))
        )
          throw new Error("This editor session has ended.");
        if (ordinary) {
          if (!ownsOrdinaryDraft())
            throw new Error("This comment draft is no longer active.");
          // A locally abandoned Send is not a replay or a server rejection.
          // Keep any prior definite conflict until an explicit Send dispatches.
          conflict.current = undefined;
        }
        if (groupContact) groupBoundary = groupReceiptBoundary();
      }
      if (groupContact) {
        const { data, headers, pinMissing } = await mutation.submitWithReceipt(
          submission,
          beforeDispatch,
        );
        if (current.current !== pending || !ownsScope()) return "blocked";
        if (
          !pinMissing &&
          groupBoundary &&
          finishGroupSave(pending, groupBoundary, data.pin, headers)
        )
          return "saved";

        // The POST was accepted. Its snapshot no longer proves the pin active,
        // so retain both drafts and allow only a read of the original key.
        track({
          ...pending,
          pending: false,
          retired: true,
          savedGroupPinId: data.pin.id,
          receiptCheck: "stale",
        });
        return "unconfirmed";
      }
      const saved = await mutation.submit(submission, beforeDispatch);
      if (current.current !== pending || !ownsScope()) return "blocked";
      track(undefined);
      if (!saved) {
        completeDeletedDraft();
        setDeletedPin(true);
        return "deleted";
      }
      const preserveDraft = completeDraft(false);
      if (selection.kind === "surface") {
        onCreate(selection, saved.pin, {
          annotated: Boolean(submission.body.annotation),
          preserveDraft,
          editorGeneration: scope.generation,
        });
      }
      return "saved";
    } catch (error) {
      if (current.current !== pending || !ownsScope()) return "blocked";
      if (error instanceof CommentDispatchBlockedError) {
        track(replay && previous ? { ...previous, retired: true } : previous);
        if (error.cause === retiredContact) return "surface-changed";
        if (preview && !isCommentPreviewHitCurrent(preview))
          return "preview-unavailable";
        throw error;
      }
      if (error instanceof SceneWriteRetiredError) {
        // A rejected dispatch isn't an ambiguous server receipt. Keep the text
        // and, for an existing recovery, leave the original attempt available.
        track(replay && previous ? unresolved(previous) : undefined);
        return "blocked";
      }
      // The backend retains the receipt after deleting the pin. This particular
      // 404 ends recovery without issuing another ID or recreating the pin.
      if (
        replay &&
        error instanceof ApiError &&
        error.status === 404 &&
        error.payload?.detail === "Comment pin not found"
      ) {
        track(undefined);
        completeDeletedDraft();
        setDeletedPin(true);
        return "deleted";
      }
      // Rejection of a retry does not prove that the original attempt failed.
      const rejected =
        error instanceof ProjectRevisionUnavailableError ||
        (error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 499);
      const revisionConflict =
        error instanceof ApiError &&
        error.payload?.code === "revision_conflict";
      // The server checks receipts before validating the target. An exact
      // replay can return an accepted message without its now-unreadable link.
      const linkUnavailable =
        Boolean(submission.body.linked_project_id) &&
        error instanceof ApiError &&
        error.status === 409 &&
        error.payload?.code === "reference_conflict" &&
        error.payload.detail === "Linked project is unavailable";
      // For file submissions the wire ETag is fixed, and the backend checks a
      // matching receipt before evaluating staleness. A revision conflict on
      // that exact replay means it did not commit. A fresh explicit send can
      // review the new revision; transport failures remain ambiguous.
      if (
        rejected &&
        (!replay ||
          linkUnavailable ||
          (revisionConflict && submission.body.file_attachments?.length))
      ) {
        track(undefined);
        if (linkUnavailable) {
          // Keep the immutable content (including encoded attachments), but
          // do not let this rejected request become another exact retry.
          trackReview({
            selection,
            submission,
            draftVersion,
            groupDraftVersions,
            pending: false,
            unavailableLink: true,
          });
          return "project-unavailable";
        }
        if (
          error instanceof ApiError &&
          error.payload?.code === REVIEWED_COMMENT_SESSION_UNVERIFIED
        )
          return "session-unverified";
        if (revisionConflict) {
          const stale = {
            selection,
            submission,
            draftVersion,
            groupDraftVersions,
            pending: false,
          };
          if (replay) trackReview(stale);
          else conflict.current = stale;
          return "conflict";
        }
        if (error instanceof ApiError && error.status === 413)
          return "too-large";
        if (
          error instanceof ApiError &&
          error.payload?.code === "invalid_comment_file"
        )
          return "invalid-files";
        return "rejected";
      }
      track(unresolved(pending));
      return "unconfirmed";
    }
  }

  function unresolved(previous: CommentAttempt<T>) {
    try {
      previous.assertDispatch?.();
      return {
        ...previous,
        pending: false,
        ...(previous.groupContact &&
          !previous.groupContact.isCurrent() && { retired: true }),
      };
    } catch {
      return { ...previous, pending: false, retired: true };
    }
  }

  async function submit(
    selection: T,
    draftVersion: symbol,
    text: string,
    annotation?: CommentAnnotationCreate,
    files?: CommentFileUpload[],
    linkedProjectId?: string,
  ) {
    const previous = current.current;
    if (
      !allowed() ||
      !ownsScope() ||
      composer.current?.selection !== selection ||
      retiredDrafts.current.has(selection) ||
      !text ||
      text.length > MAX_COMMENT_TEXT_LENGTH ||
      previous?.pending ||
      previous?.receiptCheck === "checking" ||
      currentReview.current
    )
      return "blocked";
    if (previous) {
      if (
        previous.groupContact ||
        !matches(previous, selection, text) ||
        previous.submission.body.linked_project_id !== linkedProjectId ||
        previous.submission.body.file_attachments !== files
      )
        return "blocked";
      return send(previous, previous.submission, true);
    }
    const draft = { selection, draftVersion };
    const stale = conflict.current;
    if (
      stale &&
      matches(stale, selection, text) &&
      stale.submission.body.annotation === annotation &&
      stale.submission.body.linked_project_id === linkedProjectId &&
      stale.submission.body.file_attachments === files
    ) {
      // This explicit Send owns the current form, even after reopening the
      // same pin. Keep the immutable content and UUID but read a fresh ETag.
      return send(draft, { ...stale.submission }, false);
    }
    // A frozen annotation has its own replay pose. Plain text captures only
    // the most recently rendered camera (no framebuffer read or image upload).
    const sceneView = annotation ? undefined : frameCapture.readView();
    const body = {
      text,
      client_message_id: crypto.randomUUID(),
      ...(annotation && { annotation }),
      ...(sceneView && { scene_view: sceneView }),
      ...(files?.length && { file_attachments: files }),
      ...(linkedProjectId && { linked_project_id: linkedProjectId }),
    };
    const submission: Submission =
      selection.kind === "surface"
        ? {
            kind: "create",
            body: {
              ...body,
              position: [...selection.hit.position],
              ...(selection.hit.preview
                ? {
                    preview_hit: {
                      proposal_id: selection.hit.preview.surface.proposalId,
                      revision: selection.hit.preview.surface.revision,
                    },
                  }
                : {
                    scene_object_id:
                      "modelId" in selection
                        ? selection.modelId
                        : selection.hit.sceneObjectId,
                  }),
            },
          }
        : { kind: "append", pinId: selection.id, body };
    if (annotation || files?.length) {
      // Measure the exact UTF-8 body and keep that same string for any replay.
      const serializedBody = JSON.stringify(submission.body);
      if (
        new TextEncoder().encode(serializedBody).byteLength >
        MAX_COMMENT_REQUEST_BYTES
      ) {
        return "too-large";
      }
      if (files?.length)
        return send(draft, { ...submission, serializedBody }, false);
    }
    return send(draft, submission, false);
  }

  async function retry() {
    const previous = current.current;
    if (
      owner !== null &&
      previous &&
      previous === attempt &&
      !previous.pending &&
      previous.receiptCheck !== "checking"
    ) {
      try {
        return await send(previous, previous.submission, true);
      } catch {
        return "blocked";
      }
    }
  }

  async function checkGroupReceipt() {
    const previous = current.current;
    if (
      !allowed() ||
      !ownsScope() ||
      !previous?.groupContact ||
      previous !== attempt ||
      previous.pending ||
      previous.receiptCheck === "checking"
    )
      return;
    const boundary = groupReceiptBoundary();
    const { sessionId } = boundary;
    if (!sessionId) {
      track({ ...previous, receiptCheck: "unavailable" });
      return;
    }
    const checking = { ...previous, receiptCheck: "checking" as const };
    track(checking);
    let found: { data: CommentPin; headers: Headers } | undefined;
    let receiptCheck: "absent" | "unavailable" = "unavailable";
    try {
      const read = await getCommentThreadCreateReceipt(
        projectId,
        previous.submission.body.client_message_id,
        {
          headers: { [REVIEWED_COMMENT_SESSION_HEADER]: sessionId },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (read.status === 200) found = read;
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.status === 404 &&
        error.payload?.detail === "Comment receipt not found"
      )
        receiptCheck = "absent";
    }
    if (current.current !== checking || !ownsScope()) return;
    if (!allowed() || sessionCache.read()?.session_id !== sessionId) {
      track(unresolved(previous));
      return;
    }
    if (found && finishGroupSave(checking, boundary, found.data, found.headers))
      return;
    // A redacted 404 has no ETag, so don't report it as current across a change.
    const stale =
      found ||
      (receiptCheck === "absent" &&
        boundary.revision !== getLatestObservedProjectRevision(projectId));
    track({
      ...unresolved(previous),
      receiptCheck: stale ? "stale" : receiptCheck,
    });
  }

  function retireAttempt() {
    if (
      !ownsScope() ||
      !allowed() ||
      !(attempt?.assertDispatch || attempt?.groupContact) ||
      attempt.pending ||
      current.current !== attempt
    )
      return;
    const {
      client_message_id: id,
      text,
      file_attachments,
      annotation,
    } = attempt.submission.body;
    const active = composer.current;
    const ownsGroupComposer = Boolean(attempt.groupContact?.ownsSelection());
    let editedDraft: EditedGroupDraft | null = null;
    if (
      ownsGroupComposer &&
      active?.selection === attempt.selection &&
      !active.isCurrent(attempt.draftVersion)
    ) {
      const latest = active.snapshot();
      if (latest === undefined) return;
      editedDraft = latest;
    }
    retiredDrafts.current.add(attempt.selection);
    setRecoveryCopies((copies) => [
      ...copies,
      {
        id,
        text,
        wasSaved: attempt.savedGroupPinId !== undefined,
        ...(attempt.groupContact && {
          attachments: [
            ...(file_attachments ?? []),
            ...(annotation
              ? [
                  {
                    filename: "comment-screenshot.png",
                    content_base64: annotation.png_base64,
                  },
                ]
              : []),
          ],
        }),
      },
      ...(editedDraft
        ? [{ id: `${id}:edits`, text: editedDraft.text, editedDraft }]
        : []),
    ]);
    track(undefined);
    if (!attempt.groupContact || ownsGroupComposer) onRetire(attempt.selection);
  }

  function restoreEditedDraft(id: string, selection: T) {
    const active = composer.current;
    const draft = recoveryCopies.find((copy) => copy.id === id)?.editedDraft;
    if (
      !draft ||
      !ownsScope() ||
      !allowed() ||
      current.current ||
      currentReview.current ||
      selection.kind !== "surface" ||
      selection.browserDraft ||
      !selection.placementCurrent?.() ||
      retiredDrafts.current.has(selection) ||
      selectionLifetime.current?.selection !== selection ||
      active?.selection !== selection ||
      !active.restore(draft)
    )
      return;
    setRecoveryCopies((copies) => copies.filter((copy) => copy.id !== id));
  }

  function reopenReview(reopen: (selection: T) => void) {
    if (
      !allowed() ||
      !ownsScope() ||
      !review ||
      currentReview.current !== review ||
      current.current
    )
      return;
    const selection = review.selection;
    if (selection.kind === "surface" && selection.browserDraft) {
      // An explicit reopen never revives a retired browser draft handle.
      const reopened = { ...selection, browserDraft: undefined };
      trackReview({ ...review, selection: reopened });
      reopen(reopened);
    } else {
      reopen(selection);
    }
  }

  async function sendReviewedComment(selection: T, repair?: CommentLinkEdit) {
    const reviewedScope = activeScope.current;
    if (
      !review ||
      currentReview.current !== review ||
      !reviewedScope?.session ||
      !ownsScope() ||
      current.current ||
      !targets(review, selection) ||
      Boolean(review.unavailableLink) !== Boolean(repair)
    )
      return;
    const reviewedSessionId = reviewedScope.session.session_id;
    if (!allowed()) return "blocked";
    if (!reviewedSessionId) return "session-unverified";
    // The exact receipt replay proved there was no write. Only this explicit
    // review can start a fresh submission, with a new UUID and a fresh ETag.
    const previous = review.submission;
    const text = repair ? repair.text.trim() : previous.body.text;
    if (
      !text ||
      text.length > MAX_COMMENT_TEXT_LENGTH ||
      (repair && repair.projectId === previous.body.linked_project_id)
    )
      return "blocked";
    const freshFields = {
      text,
      client_message_id: crypto.randomUUID(),
      linked_project_id: repair
        ? repair.projectId
        : previous.body.linked_project_id,
    };
    const transport = {
      reviewedSessionId,
      canonicalSessionBoundSend: Boolean(repair),
    };
    const submission: Submission =
      previous.kind === "create"
        ? {
            kind: "create",
            body: { ...previous.body, ...freshFields },
            ...transport,
          }
        : {
            kind: "append",
            pinId: previous.pinId,
            body: { ...previous.body, ...freshFields },
            ...transport,
          };
    submission.serializedBody = JSON.stringify(submission.body);
    if (
      repair &&
      new TextEncoder().encode(submission.serializedBody).byteLength >
        MAX_COMMENT_REQUEST_BYTES
    )
      return "too-large";
    let result;
    try {
      result = await send(
        review,
        submission,
        false,
        reviewedScope,
        repair &&
          (() => {
            repair.assertOpen();
            if (currentReview.current !== review)
              throw new Error("This recovered draft is no longer active.");
          }),
      );
    } catch (error) {
      if (error instanceof CommentDispatchBlockedError) return "blocked";
      throw error;
    }
    if (result === "conflict" && conflict.current?.submission === submission)
      conflict.current = undefined;
    // A blocked or rejected dispatch leaves the exact original for a fresh
    // explicit action. An uncertain dispatch now owns its own receipt recovery.
    if (
      currentReview.current === review &&
      (result === "saved" || result === "deleted" || result === "unconfirmed")
    )
      trackReview(undefined);
    return result;
  }

  return {
    editorGeneration: scope.generation,
    attempt,
    review,
    deletedPin,
    confirmedGroupSave,
    dismissConfirmedGroupSave: () => setConfirmedGroupSave(false),
    recoveryCopies,
    restoreEditedDraft,
    retireAttempt,
    dismissRecoveryCopy: (id: string) => {
      if (ownsScope() && recoveryCopies.some((copy) => copy.id === id))
        setRecoveryCopies((copies) => copies.filter((copy) => copy.id !== id));
    },
    dismissDeletedPin: () => setDeletedPin(false),
    discardReview: () => {
      if (
        ownsScope() &&
        review &&
        currentReview.current === review &&
        !current.current
      )
        trackReview(undefined);
    },
    isReviewTarget: (selection: T) =>
      review !== undefined && targets(review, selection),
    reopenReview,
    sendReviewedComment,
    submit,
    retry,
    checkGroupReceipt,
    registerComposer: (
      selection: T,
      isCurrent: NonNullable<typeof composer.current>["isCurrent"],
      complete: NonNullable<typeof composer.current>["complete"],
      editable: Pick<
        NonNullable<typeof composer.current>,
        "snapshot" | "restore" | "textVersion" | "projectLinkVersion"
      >,
    ) => {
      const mounted = { selection, isCurrent, complete, ...editable };
      composer.current = mounted;
      return () => {
        if (composer.current === mounted) composer.current = undefined;
      };
    },
    isSubmitting: (selection: T) =>
      attempt?.pending === true && targets(attempt, selection),
    ownsAttempt: (selection: T) =>
      attempt !== undefined && targets(attempt, selection),
    // The pending request owns immutable bytes, not subsequent group edits.
    locksAttachments: (selection: T) =>
      attempt !== undefined &&
      targets(attempt, selection) &&
      (!attempt.groupContact || attempt.pending),
    blocks: (
      selection: T,
      text: string,
      files?: CommentFileUpload[],
      linkedProjectId?: string,
    ) =>
      review !== undefined ||
      (attempt !== undefined &&
        (attempt.groupContact !== undefined ||
          attempt.retired === true ||
          attempt.receiptCheck === "checking" ||
          !matches(attempt, selection, text) ||
          attempt.submission.body.linked_project_id !== linkedProjectId ||
          attempt.submission.body.file_attachments !== files)),
  };
}
