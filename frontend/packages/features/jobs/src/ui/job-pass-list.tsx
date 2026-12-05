import type {
  JobDefinition,
  PassJob,
  PassStateStatus,
} from "@camera-path/types/api";

const PASS_LABELS: Record<JobDefinition["passes"][number]["type"], string> = {
  publish_image: "Publish image",
  generate_image: "Generate image",
  edit_image: "Edit image",
  generate_3dgs: "Generate 3DGS",
  replace_anchor_with_asset: "Replace anchor with asset",
};

const STATUS_BORDER: Record<PassStateStatus, string> = {
  pending: "border-border",
  running: "border-border",
  succeeded: "border-emerald-500/70",
  failed: "border-destructive/70",
};

export function JobPassList({ job }: { job?: PassJob }) {
  const passes = job?.definition.passes ?? [];

  if (passes.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Passes will appear here after the agent saves a draft.
      </p>
    );
  }

  return (
    <ol className="w-full max-w-md space-y-3" aria-label="Job passes">
      {passes.map((pass) => {
        const status = job?.execution.passes[pass.id]?.status ?? "pending";
        return (
          <li
            key={pass.id}
            className={`min-w-0 rounded-md border p-3 ${STATUS_BORDER[status]}`}
          >
            <h3 className="text-sm font-medium">{PASS_LABELS[pass.type]}</h3>
            <span className="sr-only">Status: {status}</span>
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
            <details className="mt-2 text-xs">
              <summary className="w-fit cursor-pointer text-muted-foreground">
                Inputs
              </summary>
              <pre className="mt-2 whitespace-pre-wrap break-all rounded bg-muted p-2">
                {JSON.stringify(pass.input, null, 2)}
              </pre>
            </details>
          </li>
        );
      })}
    </ol>
  );
}
