// @vitest-environment happy-dom
import { JOBS_POLL_INTERVAL_MS } from "@camera-path/api/constants";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SlotProvider } from "@camera-path/slots";
import type {
  Job,
  PassJob,
  JobSummary,
  LibraryAsset,
} from "@camera-path/types/api";
import type { InferenceStatus } from "@camera-path/types/inference";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { featureSlots } from "@host/composition/feature-slots";
import { JobsPage } from "./jobs-page";
import { JobDetailsPage } from "./job-details-page";

const replace = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ replace }),
}));

const identity = vi.hoisted(() => ({ canEdit: true, loading: false }));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => identity,
}));

const id = "443f452a-cb09-4eb5-9087-9643d99c649a";
const pending: Job = {
  id,
  name: "A wooden chair",
  type: "generation",
  status: "running",
  input: { prompt: "A wooden chair" },
  created_at: "2026-11-04T12:00:00Z",
  started_at: "2026-11-04T12:00:01Z",
  completed_at: null,
  error: null,
  assets: [],
};
const asset: LibraryAsset = {
  id: "cloud-1",
  job_id: id,
  name: "Generated cloud",
  format: "ply",
  status: "ready",
  size_bytes: 1024,
  created_at: "2026-11-01T12:00:00Z",
  tags: [],
  default_rotation_deg: [0, 0, 0],
  default_scale: 1,
  default_offset: [0, 0, 0],
  primary_file_id: "full",
  files: [
    { id: "full", format: "ply", size_bytes: 1024, download_url: "/full.ply" },
    {
      id: "preview",
      format: "ply",
      size_bytes: 128,
      download_url: "/preview.ply",
    },
  ],
};
const completed: Job = {
  ...pending,
  status: "succeeded",
  completed_at: "2026-11-04T12:01:00Z",
  assets: [asset],
};
const completedSummary: JobSummary = {
  id,
  name: "A wooden chair",
  type: "generation",
  status: "succeeded",
  created_at: completed.created_at,
  started_at: completed.started_at,
  completed_at: completed.completed_at,
  error: null,
  prompt: "A wooden chair",
  asset_count: 1,
  assets: [{ id: asset.id, name: asset.name }],
};
let jobs: JobSummary[];
let job: Job | PassJob;
let listError: boolean;
let detailStatus: number;
let worker: InferenceStatus;
const requests: { url: string; method: string }[] = [];
const clients: QueryClient[] = [];

function mount(detailId?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const page = (detailId?: string) => (
    <QueryClientProvider client={client}>
      <SlotProvider features={featureSlots}>
        {detailId ? <JobDetailsPage jobId={detailId} /> : <JobsPage />}
      </SlotProvider>
    </QueryClientProvider>
  );
  const result = render(page(detailId));
  return { client, changeJob: (next: string) => result.rerender(page(next)) };
}

beforeEach(() => {
  identity.canEdit = true;
  replace.mockReset();
  job = structuredClone(pending);
  jobs = [];
  listError = false;
  detailStatus = 200;
  worker = { connected: false, capabilities: [], available_capabilities: [] };
  requests.length = 0;
  window.history.replaceState(null, "", "/jobs");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options: RequestInit) => {
      requests.push({
        url,
        method: options.method ?? "GET",
      });
      if (url === "/api/v1/inference/status") return Response.json(worker);
      if (url === `/api/v1/jobs/${id}/stop` && options.method === "POST") {
        job = { ...job, status: "stopped" };
        return Response.json(job);
      }
      if (url === `/api/v1/jobs/${id}` && options.method === "DELETE") {
        jobs = [];
        detailStatus = 404;
        return new Response(null, { status: 204 });
      }
      if (url === "/api/v1/jobs") {
        return listError
          ? Response.json({ detail: "Unavailable" }, { status: 503 })
          : Response.json(jobs);
      }
      return detailStatus === 200
        ? Response.json(job)
        : Response.json({ detail: "Missing job" }, { status: detailStatus });
    }),
  );
});

afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
});

it("shows an empty public list without creation controls for guests", async () => {
  identity.canEdit = false;
  mount();
  await screen.findByText("No jobs yet.");
  expect(screen.queryByRole("button", { name: "Create job" })).toBeNull();
  expect(requests.every((request) => request.method === "GET")).toBe(true);
});

it("shows editors the saved draft without a separate chat or authoring controls", async () => {
  job = {
    ...pending,
    name: "Chair workflow",
    status: "draft",
    definition: { schema_version: 1, passes: [] },
    execution: { passes: {} },
  } satisfies PassJob;
  const page = mount();
  await screen.findByText("No jobs yet.");
  expect(screen.queryByRole("button", { name: "Create job" })).toBeNull();

  page.changeJob(id);
  await screen.findByRole("heading", { name: "Chair workflow" });
  expect(screen.queryByRole("region", { name: "Job agent" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Start job" })).toBeNull();
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it("shows guests the result in its pass card without requesting the conversation", async () => {
  identity.canEdit = false;
  const finished: PassJob = {
    ...completed,
    definition: {
      schema_version: 1,
      passes: [
        {
          id: "model",
          type: "generate_3dgs",
          asset_name: "Generated cloud",
          input: { image: { asset_id: "input-image" } },
        },
      ],
    },
    execution: {
      passes: { model: { status: "succeeded" } },
      asset_bindings: { model: { model: [{ asset_id: asset.id }] } },
    },
  };
  job = finished;
  mount(id);
  const list = await screen.findByRole("list", { name: "Job passes" });
  expect(within(list).getByText("Parameters and result")).toBeTruthy();
  expect(JSON.parse(list.querySelector("pre")?.textContent ?? "")).toEqual({
    ...finished.definition.passes[0],
    execution: {
      status: "succeeded",
      outputs: { model: [{ asset_id: asset.id }] },
    },
  });
  expect(
    within(list)
      .getByRole("link", { name: /Generated cloud/ })
      .getAttribute("href"),
  ).toBe(`/library/${asset.id}`);
  expect(screen.queryByRole("region", { name: "Job agent" })).toBeNull();
  expect(requests.every((request) => !request.url.endsWith("/chat"))).toBe(
    true,
  );
});

it("refreshes pass borders from their individual results while the job is active", async () => {
  const thread: { job: PassJob } = {
    job: {
      ...pending,
      definition: {
        schema_version: 1,
        passes: [
          {
            id: "image",
            type: "generate_image",
            input: { prompt: "A chair" },
          },
          {
            id: "edit",
            type: "edit_image",
            input: { image: { $ref: "image.image" }, prompt: "Make it red" },
          },
          {
            id: "model",
            type: "generate_3dgs",
            input: { image: { $ref: "edit.image" } },
          },
        ],
      },
      execution: {
        passes: {
          image: { status: "succeeded" },
          edit: { status: "running" },
          model: { status: "pending" },
        },
      },
    },
  };
  const read = vi.fn(async () => Response.json(thread.job));
  vi.stubGlobal("fetch", read);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

  try {
    mount(id);
    const list = await screen.findByRole("list", { name: "Job passes" });
    const [image, edit, model] = within(list).getAllByRole("listitem");
    expect(image.classList.contains("border-emerald-500/70")).toBe(true);
    expect(edit.classList.contains("border-border")).toBe(true);
    expect(model.classList.contains("border-border")).toBe(true);

    thread.job.status = "failed";
    thread.job.execution.passes.edit = { status: "failed" };
    await act(() => vi.advanceTimersByTimeAsync(JOBS_POLL_INTERVAL_MS));
    await within(edit).findByText("failed");
    expect(edit.classList.contains("border-destructive/70")).toBe(true);
    expect(image.classList.contains("border-emerald-500/70")).toBe(true);
    expect(model.classList.contains("border-border")).toBe(true);

    const reads = read.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(JOBS_POLL_INTERVAL_MS));
    expect(read).toHaveBeenCalledTimes(reads);
  } finally {
    vi.useRealTimers();
  }
});

it("shows saved name, explicit status, error, unknown type and direct library result links", async () => {
  jobs = [
    completedSummary,
    {
      ...completedSummary,
      id: "failed-job",
      status: "failed",
      name: "A broken chair",
      prompt: "A broken chair",
      asset_count: 0,
      assets: [],
      error: {
        code: "generation_failed",
        message: "Generation failed. Please retry later.",
      },
    },
    {
      ...completedSummary,
      id: "legacy-job",
      status: "draft",
      completed_at: null,
      started_at: null,
      type: null,
      name: null,
      prompt: null,
      created_at: null,
      asset_count: 0,
      assets: [],
    },
  ];
  mount();
  const link = await screen.findByRole("link", { name: /A wooden chair/ });
  expect(link.getAttribute("href")).toBe(`/jobs/${id}`);
  expect(screen.getByText("succeeded")).toBeTruthy();
  expect(screen.getByText("failed")).toBeTruthy();
  expect(
    screen.getByText("Generation failed. Please retry later."),
  ).toBeTruthy();
  expect(screen.getByText("Type not specified")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Generated cloud" }).getAttribute("href"),
  ).toBe("/library/cloud-1");
  expect(requests.every((r) => r.url === "/api/v1/jobs")).toBe(true);
});

it("uses the image job's saved name without fetching the deleted source image", async () => {
  jobs = [
    {
      ...completedSummary,
      name: "My source image.png",
      prompt: null,
      image_asset_id: "deleted-image",
    },
  ];
  mount();
  const link = await screen.findByRole("link", { name: /My source image.png/ });
  expect(link.getAttribute("href")).toBe(`/jobs/${id}`);
  expect(screen.queryByText("Image to 3D")).toBeNull();
  expect(requests.every((request) => request.url === "/api/v1/jobs")).toBe(
    true,
  );
});

it("retries a failed catalogue read", async () => {
  listError = true;
  jobs = [completedSummary];
  mount();
  await screen.findByRole("alert");
  listError = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("link", { name: /A wooden chair/ });
  expect(screen.getByText("1 asset")).toBeTruthy();
});

it("refreshes running jobs on SSE and links the imported asset", async () => {
  const connections: JobEventSource[] = [];
  class JobEventSource extends EventTarget {
    close = vi.fn();

    constructor(readonly url: string) {
      super();
      connections.push(this);
    }
  }
  vi.stubGlobal("EventSource", JobEventSource);
  mount(id);
  await screen.findByText("Waiting for results.");
  expect(screen.getByText(id)).toBeTruthy();
  expect(screen.getByRole("heading", { name: "A wooden chair" })).toBeTruthy();
  const source = connections[0];
  expect(source.url).toBe(`/api/v1/jobs/${id}/events`);
  job = structuredClone(completed);
  source.dispatchEvent(new Event("job-status"));
  await screen.findByText("succeeded");
  const link = screen.getByRole("link", { name: /Generated cloud/ });
  expect(link.getAttribute("href")).toBe("/library/cloud-1");
  expect(link.textContent).toContain("2 files");
  expect(screen.queryByText("Waiting for results.")).toBeNull();
  expect(source.close).toHaveBeenCalled();
});

it.each(["failed", "cancelled"] as const)(
  "stops polling a %s job without inventing results",
  async (status) => {
    job = {
      ...pending,
      status,
      completed_at: completed.completed_at,
      error:
        status === "failed"
          ? { code: "failed", message: "Generation failed." }
          : null,
    };
    mount(id);
    await screen.findByText(status);
    expect(screen.getByText("No results for this job.")).toBeTruthy();
    const count = requests.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
    });
    expect(requests.length).toBe(count);
  },
);

it("shows every result and keeps completed jobs completed after result removal", async () => {
  job = {
    ...completed,
    assets: [asset, { ...asset, id: "cloud-2", name: "Second result" }],
  };
  mount(id);
  await screen.findByRole("link", { name: /Generated cloud/ });
  expect(
    screen.getByRole("link", { name: /Second result/ }).getAttribute("href"),
  ).toBe("/library/cloud-2");
  job = { ...completed, assets: [] };
  fireEvent.click(screen.getByRole("button", { name: "Refresh job" }));
  await screen.findByText("No assets remain for this job.");
  expect(screen.getByText("succeeded")).toBeTruthy();
});

it("clears the previous job when navigating to a missing job", async () => {
  job = structuredClone(completed);
  const view = mount(id);
  await screen.findByRole("link", { name: /Generated cloud/ });
  detailStatus = 404;
  view.changeJob("unknown");
  await screen.findByRole("heading", { name: "Job not found" });
  expect(screen.queryByRole("link", { name: /Generated cloud/ })).toBeNull();
  expect(
    screen.getByRole("link", { name: "← Jobs" }).getAttribute("href"),
  ).toBe("/jobs");
});

it("enlarges unpublished chat image results without linking to a missing library page", async () => {
  job = {
    ...completed,
    type: "image_generation",
    assets: [
      {
        ...asset,
        name: "Chair.png",
        format: "png",
        status: "pending",
        download_url: `/api/v1/jobs/${id}/image`,
      },
    ],
  };
  mount(id);
  await screen.findByText("2D image generation");
  expect(screen.queryByRole("link", { name: "Open in library" })).toBeNull();
  expect(
    screen.getByRole("link", { name: "Download PNG" }).getAttribute("href"),
  ).toBe(`/api/v1/jobs/${id}/image`);
  fireEvent.click(
    await screen.findByRole("button", { name: "Enlarge Chair.png" }),
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close image" }));
});

it("updates a queued local job when a compatible worker connects, even if it is busy", async () => {
  const queued = {
    ...completedSummary,
    status: "queued",
    inference_command: "generate_model",
    completed_at: null,
  } as const;
  jobs = [queued];
  const { client } = mount();
  expect(await screen.findByText("Waiting for worker")).toBeTruthy();
  worker = {
    connected: true,
    capabilities: ["generate_model"],
    available_capabilities: [],
  };
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["inference-status"] });
  });
  expect(await screen.findByText("queued")).toBeTruthy();
});

it("stops an active pass job, confirms deletion and refreshes the Jobs list", async () => {
  jobs = [completedSummary];
  job = {
    ...pending,
    definition: { schema_version: 1, passes: [] },
    execution: { passes: {} },
  };
  const page = mount();
  await screen.findByRole("link", { name: /A wooden chair/ });
  page.changeJob(id);
  const stop = await screen.findByRole("button", { name: "Stop job" });
  expect(screen.queryByRole("button", { name: "Delete job" })).toBeNull();
  fireEvent.click(stop);
  const remove = await screen.findByRole("button", { name: "Delete job" });
  fireEvent.click(remove);
  let dialog = await screen.findByRole("alertdialog", {
    name: "Delete this job?",
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(requests.some(({ method }) => method === "DELETE")).toBe(false);
  fireEvent.click(remove);
  dialog = await screen.findByRole("alertdialog", { name: "Delete this job?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete job" }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith("/jobs"));
  expect(requests.filter(({ url }) => url === "/api/v1/jobs")).toHaveLength(2);
  expect(requests).toContainEqual({
    method: "DELETE",
    url: `/api/v1/jobs/${id}`,
  });
});
