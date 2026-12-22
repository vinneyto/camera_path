"use client";

import { useProjectsCatalog } from "@camera-path/api/resources/use-projects-catalog";
import { useProjectId } from "@camera-path/store";
import type { CommentProjectLink } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";

export function CommentProjectPicker({
  selected,
  excluded,
  onSelect,
  onCancel,
}: {
  selected?: string;
  excluded?: string;
  onSelect: (project: CommentProjectLink) => void;
  onCancel: () => void;
}) {
  const projectId = useProjectId();
  const catalog = useProjectsCatalog(true);
  const projects =
    catalog.data?.data.filter(
      ({ id }) => id !== projectId && id !== excluded,
    ) ?? [];

  return (
    <>
      {catalog.isFetching ||
      (!catalog.isFetchedAfterMount && !catalog.isPaused) ? (
        <p role="status" className="text-xs">
          Loading projects…
        </p>
      ) : catalog.error || catalog.isPaused || !catalog.data ? (
        <div className="space-y-2">
          <p role="alert" className="text-xs">
            Could not load projects.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void catalog.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : projects.length ? (
        <ul
          aria-label="Other projects"
          className="max-h-60 space-y-1 overflow-y-auto p-1"
        >
          {projects.map(({ id, name }) => (
            <li key={id}>
              <Button
                type="button"
                aria-pressed={id === selected}
                variant={id === selected ? "outline" : "ghost"}
                className="h-auto min-h-11 w-full justify-start whitespace-normal wrap-anywhere text-left"
                onClick={() => onSelect({ project_id: id, name })}
              >
                {name}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status" className="text-xs">
          No other projects are available.
        </p>
      )}
      <div className="mt-4 flex justify-end">
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </>
  );
}
