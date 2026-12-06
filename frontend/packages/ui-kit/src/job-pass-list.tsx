import type { ReactNode } from "react";
import type { JobDefinition, PassJob } from "@camera-path/types/api";
import { PassCard } from "./pass-card";
import { cn } from "./lib/cn";
import { JobResultCard } from "./job-result-card";

const PASS_LABELS: Record<JobDefinition["passes"][number]["type"], string> = {
  generate_image: "Generate image",
  edit_image: "Edit image",
  generate_3dgs: "Generate 3DGS",
  replace_anchor_with_asset: "Replace anchor with asset",
};

export function JobPassList({
  job,
  size = "default",
  imageAction,
}: {
  job: PassJob;
  size?: "default" | "compact";
  imageAction?: (asset: PassJob["assets"][number]) => ReactNode;
}) {
  const passes = job.definition.passes;
  const currentPassIds = new Set(passes.map(({ id }) => id));
  const assetBindings = job.execution.asset_bindings ?? {};
  const earlierAssetIds = new Set(
    Object.entries(assetBindings)
      .filter(([passId]) => !currentPassIds.has(passId))
      .flatMap(([, outputs]) => Object.values(outputs).flat())
      .map(({ asset_id }) => asset_id),
  );
  const earlierResults = job.assets.filter(({ id }) => earlierAssetIds.has(id));

  if (passes.length === 0 && earlierResults.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {job.status === "draft"
          ? "No passes in this draft."
          : "No passes recorded."}
      </p>
    );
  }

  return (
    <div
      className={cn(
        "mx-auto w-full",
        size === "compact" ? "space-y-2" : "max-w-md space-y-3",
      )}
    >
      {passes.length > 0 && (
        <ol aria-label="Job passes">
          {passes.map((pass) => {
            const run = job.execution.passes[pass.id];
            const bindings = assetBindings[pass.id] ?? {};
            const assetIds = new Set(
              Object.values(bindings)
                .flat()
                .map(({ asset_id }) => asset_id),
            );
            return (
              <PassCard
                key={pass.id}
                label={PASS_LABELS[pass.type]}
                status={run?.status}
                error={run?.error?.message}
                details={{
                  ...pass,
                  execution: {
                    ...run,
                    outputs: { ...run?.outputs, ...bindings },
                  },
                }}
                size={size}
              >
                <code className="break-all text-xs text-muted-foreground">
                  {pass.id}
                </code>
                {Object.entries(pass.input).map(([input, value]) => {
                  if (!value || typeof value !== "object" || !("$ref" in value))
                    return null;
                  return (
                    <p
                      className="mt-1 break-all text-xs text-muted-foreground"
                      key={input}
                    >
                      {input} ← <code>{String(value.$ref)}</code>
                    </p>
                  );
                })}
                {job.assets
                  .filter((asset) => assetIds.has(asset.id))
                  .map((asset) => (
                    <div className="mt-2" key={asset.id}>
                      <JobResultCard
                        asset={asset}
                        size={size}
                        imageAction={imageAction?.(asset)}
                      />
                    </div>
                  ))}
              </PassCard>
            );
          })}
        </ol>
      )}
      {earlierResults.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Earlier results</p>
          {earlierResults.map((asset) => (
            <JobResultCard
              key={asset.id}
              asset={asset}
              size={size}
              imageAction={imageAction?.(asset)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
