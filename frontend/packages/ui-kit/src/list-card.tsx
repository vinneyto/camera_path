"use client";

import Link from "next/link";
import type { MouseEventHandler, ReactNode } from "react";
import { Card } from "./card";
import { ListThumbnail } from "./list-thumbnail";

interface ListCardProps {
  href: string;
  title: string;
  thumbnailUrl?: string | null;
  leading?: ReactNode;
  children?: ReactNode;
  busy?: boolean;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
}

export function ListCard({
  href,
  title,
  thumbnailUrl,
  leading,
  children,
  busy,
  onContextMenu,
}: ListCardProps) {
  return (
    <Card
      className="relative isolate flex min-w-0 items-center gap-3 p-3 transition-colors hover:border-primary/40 hover:bg-accent/50"
      onContextMenu={onContextMenu}
    >
      {leading}
      <ListThumbnail url={thumbnailUrl} name={title} busy={busy} />
      <div className="min-w-0 flex-1">
        <Link
          className="block truncate text-xs font-medium after:absolute after:inset-0 after:z-10 after:rounded-lg after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-offset-2 focus-visible:after:ring-offset-background"
          href={href}
        >
          {title}
        </Link>
        {children}
      </div>
    </Card>
  );
}
