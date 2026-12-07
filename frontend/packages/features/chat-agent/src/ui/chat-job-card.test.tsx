// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import type { PassJob } from "@camera-path/types/api";
import { afterEach, expect, it, vi } from "vitest";
import { ChatMessageGroup } from "./chat-message-group";

const jobId = "chair-workflow";
const pass: PassJob["definition"]["passes"][number] = {
  id: "chair_image",
  type: "generate_image",
  asset_name: "Chair study",
  input: { prompt: "A wooden chair" },
};
const job: PassJob = {
  id: jobId,
  name: "Chair workflow",
  type: null,
  input: null,
  status: "running",
  created_at: null,
  started_at: null,
  completed_at: null,
  error: null,
  definition: { passes: [pass] },
  execution: { passes: { [pass.id]: { status: "running" } } },
  assets: [],
};

vi.mock("@camera-path/api/resources", () => ({
  useJobResource: (id: string) => ({
    data: id === jobId ? { status: 200, data: job } : undefined,
  }),
}));

afterEach(cleanup);

it("shows the linked job and its full pass definition in chat", () => {
  render(
    <ChatMessageGroup
      message={{
        id: "message",
        role: "user",
        content: "Draw a chair",
        selected_object: null,
        attachments: [],
        job_ids: [jobId],
      }}
    />,
  );

  expect(
    screen.getByRole("link", { name: "Chair workflow" }).getAttribute("href"),
  ).toBe(`/jobs/${jobId}`);
  const list = screen.getByRole("list", { name: "Job passes" });
  expect(within(list).getByText("Generate image")).toBeTruthy();
  expect(within(list).getByRole("listitem").classList.contains("p-2")).toBe(
    true,
  );
  expect(JSON.parse(list.querySelector("pre")?.textContent ?? "")).toEqual({
    ...pass,
    execution: { status: "running", outputs: {} },
  });
});
