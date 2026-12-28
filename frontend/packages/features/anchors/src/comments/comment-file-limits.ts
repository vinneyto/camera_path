export const COMMENT_FILE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
} as const;

export const MAX_COMMENT_FILES = 4;
export const MAX_COMMENT_FILE_BYTES = 8 * 1024 ** 2;
export const MAX_COMMENT_FILES_BYTES = 12 * 1024 ** 2;

// Match the existing screenshot budget. The www editor uses Vercel's Node.js
// function (4.5 MB by default); Scene's Caddy routes these requests directly to Next.
export const MAX_COMMENT_REQUEST_BYTES = 4_000_000;
export const COMMENT_REQUEST_TOO_LARGE =
  "This message exceeds the attachment upload limit. Remove a file or the screenshot, or use smaller files.";

export const COMMENT_SEND_ERRORS = {
  "surface-changed":
    "The scene changed. Place a new comment on the current surface.",
  conflict: "The project changed. Review the latest data, then send again.",
  rejected: "The comment was not saved. Your draft is still here.",
  "preview-unavailable":
    "This After preview has changed. Place a new comment on the current geometry.",
  "session-unverified":
    "Could not verify the editor session. The comment was not sent; your draft is still here.",
  "too-large": `${COMMENT_REQUEST_TOO_LARGE} Your draft is still here.`,
  "invalid-files":
    "An attached file was rejected. Remove or replace it and send again. Your draft is still here.",
  "project-unavailable":
    "The linked project is unavailable. Remove or replace the link to send your draft.",
} as const;
