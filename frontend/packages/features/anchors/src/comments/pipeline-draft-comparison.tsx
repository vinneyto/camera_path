"use client";

import type { ProjectedPipelineDraft } from "@camera-path/types/api";

const passLabels = {
  generate_image: "Generate image",
  edit_image: "Edit image",
  generate_3dgs: "Generate 3D splat",
  replace_anchor_with_asset: "Replace anchor with asset",
};

export function PipelineDraftComparison({
  draft,
  before,
}: {
  draft: ProjectedPipelineDraft | null;
  before: boolean;
}) {
  return (
    <section
      aria-label="Pipeline draft"
      className="w-full rounded-md border bg-muted/40 p-2 text-xs"
    >
      <h3 className="font-medium">
        {before ? "Saved pipeline draft" : "Proposed pipeline draft"}
      </h3>
      {!draft ? (
        <p className="text-muted-foreground">No saved pipeline draft.</p>
      ) : (
        <>
          {draft.name && <p className="wrap-anywhere">{draft.name}</p>}
          <ol className="mt-1 max-h-32 space-y-1 overflow-y-auto">
            {draft.definition.passes.map((pass) => (
              <li
                key={pass.id}
                className="wrap-anywhere rounded bg-background/70 p-1.5"
              >
                <strong>{passLabels[pass.type]}</strong> <code>{pass.id}</code>
                {"asset_name" in pass && pass.asset_name && (
                  <p>Output name: {pass.asset_name}</p>
                )}
                {"prompt" in pass.input && (
                  <p className="whitespace-pre-wrap">{pass.input.prompt}</p>
                )}
                {"image" in pass.input && (
                  <p>
                    Image:{" "}
                    {"$ref" in pass.input.image
                      ? pass.input.image.$ref
                      : [pass.input.image.asset_id, pass.input.image.file_id]
                          .filter(Boolean)
                          .join(" / ")}
                  </p>
                )}
                {"asset" in pass.input && (
                  <>
                    <p>Anchor: {pass.input.anchor_id}</p>
                    <p>
                      Asset:{" "}
                      {"$ref" in pass.input.asset
                        ? pass.input.asset.$ref
                        : [pass.input.asset.asset_id, pass.input.asset.file_id]
                            .filter(Boolean)
                            .join(" / ")}
                    </p>
                  </>
                )}
              </li>
            ))}
          </ol>
          {!before && (
            <p className="mt-1 text-muted-foreground">
              Apply saves the draft without running it.
            </p>
          )}
        </>
      )}
    </section>
  );
}
