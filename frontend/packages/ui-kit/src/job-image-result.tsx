"use client";

import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import type { LibraryAsset } from "@camera-path/types/api";
import { Card } from "./card";
import { ImagePreview } from "./image-preview";

export function JobImageResult({
  asset,
  size,
  action,
}: {
  asset: LibraryAsset;
  size: "default" | "compact";
  action?: ReactNode;
}) {
  const url = asset.download_url ?? asset.thumbnail_url;
  return (
    <Card className={size === "compact" ? "space-y-2 p-2" : "space-y-3 p-4"}>
      {url && (
        <ImagePreview name={asset.name}>
          <Image
            src={url}
            alt={asset.name}
            fill
            unoptimized
            sizes="90vw"
            className="object-contain"
          />
        </ImagePreview>
      )}
      <p className="break-words text-xs font-medium">{asset.name}</p>
      <div className="flex flex-wrap gap-3 text-xs">
        {asset.status === "ready" ? (
          <Link href={`/library/${asset.id}`} className="hover:underline">
            Open in library
          </Link>
        ) : (
          <span className="text-muted-foreground">
            Chat version · not published yet
          </span>
        )}
        {action}
        {url && (
          <a href={url} download={asset.name} className="hover:underline">
            Download PNG
          </a>
        )}
      </div>
    </Card>
  );
}
