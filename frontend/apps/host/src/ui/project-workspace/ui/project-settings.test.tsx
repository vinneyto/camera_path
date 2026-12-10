// @vitest-environment happy-dom

import { forgetProjectRevision } from "@camera-path/api/client/orval-fetch";
import { slots } from "@camera-path/feature-projects";
import { Slot, SlotProvider } from "@camera-path/slots";
import { ResourceScopeProvider } from "@camera-path/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateProjectMetadata } from "@host/server/project-share-metadata";

const identity = vi.hoisted(() => ({ canEdit: true }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => identity,
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "camerapath.example" }),
}));

const first = "settings-first";
const second = "settings-second";
const projectUrl = (id: string) => `/api/v1/projects/${id}`;
const projectData = new Map<
  string,
  { id: string; name: string; revision: number; cover_version: string | null }
>();
const writes: { path: string; etag: string | null; asset: string | null }[] =
  [];
let rejectWrite: boolean;

beforeEach(() => {
  identity.canEdit = true;
  rejectWrite = false;
  writes.length = 0;
  projectData.set(first, {
    id: first,
    name: "First scene",
    revision: 4,
    cover_version: null,
  });
  projectData.set(second, {
    id: second,
    name: "Second scene",
    revision: 8,
    cover_version: "second-cover",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = new URL(input, "https://camerapath.example").pathname;
      if (path === "/api/v1/library") {
        return Response.json([
          {
            id: "one",
            name: "First image",
            status: "ready",
            format: "png",
            size_bytes: 300,
          },
          {
            id: "two",
            name: "Second image",
            status: "ready",
            format: "jpeg",
            size_bytes: 300,
          },
          {
            id: "model",
            name: "Ineligible model",
            status: "ready",
            format: "ply",
            size_bytes: 300,
          },
        ]);
      }
      for (const [id, project] of projectData) {
        if (path === `${projectUrl(id)}/cover` && init?.method === "PUT") {
          const etag = new Headers(init.headers).get("If-Match");
          const { asset_id: asset } = JSON.parse(String(init.body));
          writes.push({ path, etag, asset });
          if (rejectWrite || etag !== `"${project.revision}"`) {
            return Response.json(
              { detail: "Project changed. Try again." },
              { status: 409 },
            );
          }
          project.revision++;
          project.cover_version = asset ? `cover-${asset}` : null;
        } else if (path !== projectUrl(id)) {
          continue;
        }
        return Response.json(project, {
          headers: { ETag: `"${project.revision}"` },
        });
      }
      return Response.json({ detail: "Not found" }, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  projectData.clear();
  forgetProjectRevision(first);
  forgetProjectRevision(second);
  vi.unstubAllGlobals();
});

function openSettings(id: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ResourceScopeProvider projectId={id}>
        <SlotProvider features={[slots]}>
          <Slot name="project.headerStatus" />
          <Slot name="project.settings" />
        </SlotProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>,
  );
}

it("sets, replaces, and removes a project cover with the latest revision and public metadata", async () => {
  openSettings(first);
  expect(
    screen.getByRole("link", { name: "Project settings" }).getAttribute("href"),
  ).toBe(`/projects/${first}/settings`);
  expect(
    screen.getByRole("link", { name: "Back to project" }).getAttribute("href"),
  ).toBe(`/projects/${first}`);
  await screen.findByText("No cover set.");
  await screen.findByRole("option", { name: "First image" });
  expect(screen.queryByRole("option", { name: "Ineligible model" })).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Library image" }), {
    target: { value: "one" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set cover" }));
  const preview = await screen.findByRole("img", {
    name: "Current project cover",
  });
  expect(preview.getAttribute("src")).toBe(
    `${projectUrl(first)}/cover/cover-one`,
  );
  await screen.findByText("Project cover saved.");

  fireEvent.change(screen.getByRole("combobox"), { target: { value: "two" } });
  fireEvent.click(screen.getByRole("button", { name: "Replace cover" }));
  await waitFor(() =>
    expect(preview.getAttribute("src")).toBe(
      `${projectUrl(first)}/cover/cover-two`,
    ),
  );
  await screen.findByText("Project cover saved.");

  const metadata = await generateProjectMetadata({
    params: Promise.resolve({ projectId: first }),
  });
  expect(metadata.openGraph?.images).toEqual([
    {
      url: new URL(
        `https://camerapath.example${projectUrl(first)}/cover/cover-two`,
      ),
      type: "image/jpeg",
      alt: "First scene",
    },
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Remove cover" }));
  await screen.findByText("No cover set.");
  expect(writes).toEqual([
    { path: `${projectUrl(first)}/cover`, etag: '"4"', asset: "one" },
    { path: `${projectUrl(first)}/cover`, etag: '"5"', asset: "two" },
    { path: `${projectUrl(first)}/cover`, etag: '"6"', asset: null },
  ]);
  expect(projectData.get(second)?.cover_version).toBe("second-cover");
  expect(
    await generateProjectMetadata({
      params: Promise.resolve({ projectId: first }),
    }),
  ).toEqual({});
});

it("shows only the preview to read-only visitors", async () => {
  identity.canEdit = false;
  openSettings(second);
  expect((await screen.findByRole("img")).getAttribute("src")).toBe(
    `${projectUrl(second)}/cover/second-cover`,
  );
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Remove cover" })).toBeNull();
  expect(writes).toEqual([]);
});

it("keeps the preview when a change fails", async () => {
  rejectWrite = true;
  openSettings(second);
  await screen.findByRole("img");
  fireEvent.click(screen.getByRole("button", { name: "Remove cover" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Project changed. Try again.",
  );
  expect(screen.getByRole("img").getAttribute("src")).toBe(
    `${projectUrl(second)}/cover/second-cover`,
  );
});
