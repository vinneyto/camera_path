// @vitest-environment happy-dom
import { SlotProvider } from "@camera-path/slots";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectHeader } from "./project-header";

vi.mock("@host/ui/app-shell/inference-worker-indicator", () => ({
  InferenceWorkerIndicator: () => <span role="status">Inference worker</span>,
}));
vi.mock("@host/ui/commands/workspace-commands", () => ({
  WorkspaceCommands: () => null,
}));

afterEach(cleanup);

it("keeps only the worker indicator in the desktop-only header wrapper", () => {
  render(
    <SlotProvider
      features={[
        {
          project: {
            headerStatus: [() => <span>Other project status</span>],
          },
        },
      ]}
    >
      <ProjectHeader title="Scene" revision={1} />
    </SlotProvider>,
  );

  const workerWrapper = screen.getByRole("status").closest(".hidden");
  expect(workerWrapper?.classList.contains("md:contents")).toBe(true);
  expect(
    screen.getByText("Other project status").closest(".hidden"),
  ).toBeNull();
});
