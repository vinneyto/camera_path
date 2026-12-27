"use client";

import type { CommentFileUpload } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { X } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import {
  COMMENT_FILE_TYPES,
  COMMENT_REQUEST_TOO_LARGE,
  MAX_COMMENT_FILES,
  MAX_COMMENT_FILES_BYTES,
  MAX_COMMENT_FILE_BYTES,
  MAX_COMMENT_REQUEST_BYTES,
} from "./comment-file-limits";
import { readCommentFile } from "./read-comment-file";

const ACCEPT = [
  ...new Set(Object.values(COMMENT_FILE_TYPES)),
  ...Object.keys(COMMENT_FILE_TYPES).map((suffix) => `.${suffix}`),
].join(",");

export type CommentFileDraft = {
  uploads: CommentFileUpload[];
  sizes: number[];
};

export function useCommentFileDraft(
  locked: boolean,
  onChange: () => void,
  attachmentTrigger: RefObject<HTMLButtonElement | null>,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<CommentFileDraft>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();

  async function pick(files: File[]) {
    if (!files.length || locked || reading) return;
    setError(undefined);
    onChange();
    const count = draft?.uploads.length ?? 0;
    if (count + files.length > MAX_COMMENT_FILES) {
      setError("Attach at most four files per comment.");
      return;
    }
    const names = files.map(({ name }) => name.trim().normalize("NFC"));
    for (const [index, file] of files.entries()) {
      const filename = names[index];
      const match = /^(.*)\.([a-z]+)$/i.exec(filename);
      const suffix = match?.[2].toLowerCase() as
        keyof typeof COMMENT_FILE_TYPES | undefined;
      const mime =
        suffix &&
        Object.hasOwn(COMMENT_FILE_TYPES, suffix) &&
        COMMENT_FILE_TYPES[suffix];
      if (
        !mime ||
        (file.type && file.type !== mime) ||
        !match?.[1].replace(/[ .]/g, "") ||
        /[\/\\\p{C}]/u.test(file.name) ||
        [...file.name].length > 200
      ) {
        setError(
          `${file.name}: select a PNG, JPEG, WebP or PDF with a valid filename.`,
        );
        return;
      }
      if (file.size === 0 || file.size > MAX_COMMENT_FILE_BYTES) {
        setError(`${filename} must be nonempty and no larger than 8 MiB.`);
        return;
      }
    }
    const sizes = [...(draft?.sizes ?? []), ...files.map(({ size }) => size)];
    if (
      sizes.reduce((total, size) => total + size, 0) > MAX_COMMENT_FILES_BYTES
    ) {
      setError("Attached files must total no more than 12 MiB.");
      return;
    }
    // Reject selections that cannot fit even without text or a screenshot.
    // The send path checks the exact JSON, including base64 padding and UTF-8.
    if (
      sizes.reduce((total, size) => total + 4 * Math.ceil(size / 3), 0) >=
      MAX_COMMENT_REQUEST_BYTES
    ) {
      setError(COMMENT_REQUEST_TOO_LARGE);
      return;
    }

    setReading(true);
    try {
      const uploads = await Promise.all(
        files.map((file, i) => readCommentFile(file, names[i])),
      );
      // Receipt confirmation may prune already-saved files during the read.
      setDraft((current) => ({
        uploads: [...(current?.uploads ?? []), ...uploads],
        sizes: [...(current?.sizes ?? []), ...files.map(({ size }) => size)],
      }));
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not read the selected files.",
      );
    } finally {
      setReading(false);
    }
  }

  return {
    open: () => inputRef.current?.click(),
    pickerDisabled: locked || reading,
    uploads: draft?.uploads,
    snapshot: draft,
    reading,
    restore: setDraft,
    forgetSubmitted(saved?: readonly CommentFileUpload[]) {
      if (!draft || !saved?.length) return Boolean(draft) || reading;
      setDraft((current) => {
        if (!current) return;
        const keep = current.uploads.map((upload) => !saved.includes(upload));
        return keep.some(Boolean)
          ? {
              uploads: current.uploads.filter((_, index) => keep[index]),
              sizes: current.sizes.filter((_, index) => keep[index]),
            }
          : undefined;
      });
      return reading || draft.uploads.some((upload) => !saved.includes(upload));
    },
    blocked: reading || Boolean(error),
    clear() {
      setDraft(undefined);
      setError(undefined);
    },
    content: (
      <>
        <input
          ref={inputRef}
          type="file"
          aria-label="Choose comment files"
          hidden
          accept={ACCEPT}
          multiple
          disabled={locked || reading}
          onChange={({ currentTarget }) => {
            const files = Array.from(currentTarget.files ?? []);
            currentTarget.value = "";
            void pick(files);
          }}
        />
        {draft && (
          <>
            <p className="text-xs text-muted-foreground">
              Attached files are private and are uploaded when you send.
            </p>
            <ul
              aria-label="Pending files"
              className="max-h-28 space-y-1 overflow-y-auto overscroll-contain"
            >
              {draft.uploads.map(({ filename }, index) => (
                <li
                  key={`${index}:${filename}`}
                  className="flex min-w-0 items-center gap-1 rounded-md bg-muted/50 px-2 text-xs"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {filename}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="shrink-0"
                    aria-label={`Remove ${filename}`}
                    disabled={locked || reading}
                    onClick={() => {
                      attachmentTrigger.current?.focus({ preventScroll: true });
                      setDraft(
                        draft.uploads.length === 1
                          ? undefined
                          : {
                              uploads: draft.uploads.filter(
                                (_, i) => i !== index,
                              ),
                              sizes: draft.sizes.filter((_, i) => i !== index),
                            },
                      );
                      onChange();
                    }}
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}
        <p aria-live="polite" className={reading ? "text-xs" : "sr-only"}>
          {reading
            ? "Preparing files…"
            : draft
              ? `${draft.uploads.length} ${draft.uploads.length === 1 ? "file" : "files"} pending.`
              : ""}
        </p>
        {error && (
          <div className="space-y-1 text-xs">
            <p role="alert" className="wrap-anywhere text-destructive">
              {error} No new files were attached.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setError(undefined)}
            >
              Dismiss file error
            </Button>
          </div>
        )}
      </>
    ),
  };
}
