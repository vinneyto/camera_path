"use client";

import { useProjectId } from "@camera-path/store";
import { Settings } from "lucide-react";
import Link from "next/link";

export function ProjectSettingsLink() {
  const projectId = useProjectId();
  return (
    <Link
      href={`/projects/${encodeURIComponent(projectId)}/settings`}
      aria-label="Project settings"
      title="Project settings"
      className="inline-flex size-10 shrink-0 items-center justify-center gap-1.5 rounded-md text-xs font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring md:h-8 md:w-auto md:px-2"
    >
      <Settings className="size-4" aria-hidden="true" />
      <span className="hidden lg:inline">Project settings</span>
    </Link>
  );
}
