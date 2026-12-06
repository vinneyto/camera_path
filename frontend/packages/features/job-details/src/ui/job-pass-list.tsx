import type { JobDefinition, PassJob } from "@camera-path/types/api";
import { PassCard } from "@camera-path/ui-kit/pass-card";
import { JobResultCard } from "./job-result-card";

const PASS_LABELS: Record<JobDefinition["passes"][number]["type"], string> = {
  publish_image: "Publish image",
  generate_image: "Generate image",
  edit_image: "Edit image",
  generate_3dgs: "Generate 3DGS",
  replace_anchor_with_asset: "Replace anchor with asset",
};

export function JobPassList({ job }: { job: PassJob }) {
  const passes = job.definition.passes;

  if (passes.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Passes will appear here after the agent saves a draft.
      </p>
    );
  }

  return (
    <ol className="mx-auto w-full max-w-md space-y-3" aria-label="Job passes">
      {passes.map((pass) => {
        const run = job.execution.passes[pass.id];
        const bindings = job.execution.asset_bindings?.[pass.id] ?? {};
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
              input: pass.input,
              output: { ...run?.outputs, ...bindings },
            }}
            bordered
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
                  <JobResultCard asset={asset} />
                </div>
              ))}
          </PassCard>
        );
      })}
    </ol>
  );
}
