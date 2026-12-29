import type { CommentProjectLink } from "@camera-path/types/api";
import type { useCommentAnnotation } from "./use-comment-annotation";
import type { useCommentDraftRevision } from "./use-comment-draft-revision";
import type { useCommentFileDraft } from "./use-comment-file-draft";
import type {
  EditedGroupDraft,
  SavedPlacementContent,
} from "./use-comment-submission";

export function createGroupDraftRecovery({
  draft,
  text,
  projectLink,
  files,
  annotation,
  replaceTextAndLink,
}: {
  draft: ReturnType<typeof useCommentDraftRevision>;
  text: string;
  projectLink?: CommentProjectLink;
  files: ReturnType<typeof useCommentFileDraft>;
  annotation: ReturnType<typeof useCommentAnnotation>;
  replaceTextAndLink: (text: string, project?: CommentProjectLink) => void;
}) {
  const { version } = draft;
  const busy =
    files.reading || annotation.capturing || Boolean(annotation.draft);
  const hasContent = Boolean(
    text || projectLink || files.snapshot || annotation.frame,
  );
  return {
    busy,
    composerId: draft.composerId,
    textVersion: draft.textVersion,
    projectLinkVersion: draft.projectLinkVersion,
    snapshot(): EditedGroupDraft | null | undefined {
      if (busy || !draft.isCurrent(version)) return;
      return hasContent
        ? {
            text,
            projectLink,
            files: files.snapshot,
            screenshot: annotation.snapshot,
          }
        : null;
    },
    restore(next: EditedGroupDraft) {
      if (busy || hasContent || !draft.isCurrent(version)) return false;
      draft.change("text", "projectLink");
      replaceTextAndLink(next.text, next.projectLink);
      files.restore(next.files);
      annotation.restore(next.screenshot);
      return true;
    },
    retainEditsAfterSave(sent: SavedPlacementContent) {
      // Remove only assets from the confirmed message, not later picks or
      // screenshot edits. This is local cleanup, never another submission.
      const unrendered = draft.hasUnrenderedEdits();
      const remainingFiles = files.forgetSubmitted(sent.body.file_attachments);
      const remainingScreenshot = annotation.forgetSubmitted(
        sent.body.annotation ?? undefined,
      );
      // Selecting the same project again is a new attachment, not the one sent.
      const remainingLink =
        projectLink?.project_id === sent.body.linked_project_id &&
        draft.projectLinkVersion() === sent.projectLinkVersion
          ? undefined
          : projectLink;
      const remainingText =
        draft.textVersion() === sent.textVersion ? "" : text;
      if (!unrendered) replaceTextAndLink(remainingText, remainingLink);
      return Boolean(
        remainingText ||
        remainingFiles ||
        remainingScreenshot ||
        remainingLink ||
        unrendered,
      );
    },
  };
}
