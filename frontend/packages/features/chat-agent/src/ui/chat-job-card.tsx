"use client";

import { useJobResource } from "@camera-path/api/resources";
import type { LibraryAsset } from "@camera-path/types/api";
import { isPassJob } from "@camera-path/types/is-pass-job";
import { JobPassList } from "@camera-path/ui-kit/job-pass-list";
import { JobResultCard } from "@camera-path/ui-kit/job-result-card";
import { Badge, Button, Card } from "@camera-path/ui-kit";
import Link from "next/link";

export function ChatJobCard({
  id,
  onUseImage,
  disabled,
}: {
  id: string;
  onUseImage?: (asset: LibraryAsset) => void;
  disabled?: boolean;
}) {
  const resource = useJobResource(id, { live: false });
  const job = resource.data?.status === 200 ? resource.data.data : undefined;

  return (
    <Card className="mx-3 my-2 min-w-0 space-y-2 p-2">
      <div className="flex items-start justify-between gap-2">
        <Link
          href={`/jobs/${encodeURIComponent(id)}`}
          className="min-w-0 break-words text-xs font-semibold hover:underline"
        >
          {job?.name ?? "View job"}
        </Link>
        {job && <Badge className="shrink-0">{job.status}</Badge>}
      </div>
      {isPassJob(job) ? (
        <JobPassList
          job={job}
          size="compact"
          imageAction={
            onUseImage
              ? (asset) =>
                  asset.status === "ready" && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-auto p-0 text-xs hover:underline"
                      disabled={disabled}
                      onClick={() => onUseImage(asset)}
                    >
                      Use image for 3D
                    </Button>
                  )
              : undefined
          }
        />
      ) : job ? (
        job.assets.map((asset) => (
          <JobResultCard asset={asset} key={asset.id} size="compact" />
        ))
      ) : (
        <p className="text-xs text-muted-foreground" role="status">
          {resource.notFound
            ? "Job not found"
            : resource.isError
              ? "Could not load job"
              : "Loading job…"}
        </p>
      )}
    </Card>
  );
}
