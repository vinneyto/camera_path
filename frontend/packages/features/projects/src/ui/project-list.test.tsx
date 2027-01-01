// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectMetadata } from "@camera-path/types/api";
import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import { ProjectList } from "./project-list";

const editor = vi.hoisted(() => ({ active: true }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: editor.active }),
}));

const cover = "a".repeat(64);
const project: ProjectMetadata = {
  id: "covered-scene",
  name: "LongUnbrokenProjectName".repeat(12),
  cover_version: cover,
  revision: 1,
  anchor_count: 2,
  segment_count: 1,
};
const plain = {
  ...project,
  id: "plain-scene",
  name: "Plain scene",
  cover_version: null,
};

afterEach(() => {
  cleanup();
  editor.active = true;
});

it("links by project name and shows a versioned cover without selection controls", () => {
  render(
    <ProjectList
      projects={[project]}
      loading={false}
      onDelete={vi.fn()}
      onDuplicate={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("link", { name: project.name }).getAttribute("href"),
  ).toBe(`/projects/${project.id}`);
  const image = screen.getByRole<HTMLImageElement>("img", {
    name: `${project.name} preview`,
  });
  const url = new URL(image.src, window.location.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname).toBe(`/api/v1/projects/${project.id}/cover/${cover}`);
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("renders the same thumbnail frame without an image for a project without a cover", () => {
  render(
    <ProjectList
      projects={[project, plain]}
      loading={false}
      onDelete={vi.fn()}
      onDuplicate={vi.fn()}
    />,
  );
  const [covered, fallback] = screen.getAllByRole("listitem");
  const frame = within(covered).getByRole("img").parentElement!;
  expect(within(fallback).queryByRole("img")).toBeNull();
  expect(fallback.querySelector(".lucide-box")?.parentElement?.className).toBe(
    frame.className,
  );
});

it("dispatches distinct editor-only duplicate and delete actions for the selected card", () => {
  const onDelete = vi.fn();
  const onDuplicate = vi.fn();
  const list = (
    <ContextMenuProvider>
      <ProjectList
        projects={[project]}
        loading={false}
        onDelete={onDelete}
        onDuplicate={onDuplicate}
      />
    </ContextMenuProvider>
  );
  const { rerender } = render(list);
  fireEvent.contextMenu(screen.getByRole("img"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate project" }));
  expect(onDuplicate).toHaveBeenCalledExactlyOnceWith(project);
  expect(onDelete).not.toHaveBeenCalled();
  fireEvent.contextMenu(screen.getByRole("img"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete project" }));
  expect(onDelete).toHaveBeenCalledWith(project);
  editor.active = false;
  rerender(
    <ContextMenuProvider>
      <ProjectList
        projects={[project]}
        loading={false}
        onDelete={onDelete}
        onDuplicate={onDuplicate}
      />
    </ContextMenuProvider>,
  );
  fireEvent.contextMenu(screen.getByRole("img"));
  expect(screen.queryByRole("menu")).toBeNull();
});
