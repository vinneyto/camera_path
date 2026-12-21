"use client";

import type { CommentFileAttachment } from "@camera-path/types/api";
import { Download, FileText } from "lucide-react";
import { useState } from "react";
import { CommentImageLightbox } from "./comment-image-lightbox";

export function CommentFileOriginal({ file }: { file: CommentFileAttachment }) {
  const [failedPreview, setFailedPreview] = useState<string>();
  const {
    download_url,
    filename,
    library_asset_id,
    library_file_id,
    media_type,
    thumbnail_url,
  } = file;
  // Only accept the exact same-origin private route for this descriptor. Never
  // embed original (including mislabeled PDF) bytes as a thumbnail fallback.
  const expected = `/api/v1/library/${library_asset_id}/files/${library_file_id}/original`;
  const valid =
    /^[\w-]+$/.test(library_asset_id) && /^[\w-]+$/.test(library_file_id);
  const download =
    valid && download_url === expected ? download_url : undefined;
  const preview =
    valid &&
    (media_type === "image/png" ||
      media_type === "image/jpeg" ||
      media_type === "image/webp") &&
    thumbnail_url === `${expected}?thumbnail=true` &&
    thumbnail_url !== failedPreview
      ? thumbnail_url
      : undefined;

  return (
    <li className="min-w-0 rounded-md border p-1.5">
      {preview &&
        (download ? (
          <CommentImageLightbox
            thumbnailSrc={preview}
            originalSrc={download}
            alt={`${filename} preview`}
            openLabel={`Open ${filename}`}
            thumbnailClassName="mb-1 max-h-24"
            onThumbnailError={() => setFailedPreview(preview)}
          />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- private PNG uses same-origin cookies.
          <img
            src={preview}
            alt={`${filename} preview`}
            className="mb-1 max-h-24 max-w-full rounded object-contain"
            onError={() => setFailedPreview(preview)}
          />
        ))}
      {download ? (
        <a
          href={download}
          download
          className="flex min-h-8 items-center gap-1.5 rounded px-1 text-xs underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <Download aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only">Download </span>
          <span className="min-w-0 wrap-anywhere">{filename}</span>
        </a>
      ) : (
        <p className="flex items-center gap-1.5 text-xs">
          <FileText aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 wrap-anywhere">
            {filename} (download unavailable)
          </span>
        </p>
      )}
    </li>
  );
}
