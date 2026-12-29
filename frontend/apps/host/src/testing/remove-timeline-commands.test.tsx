// @vitest-environment happy-dom
import { CommandsProvider } from "@camera-path/commands";
import { slots as aim } from "@camera-path/feature-camera-aim";
import { slots as orientation } from "@camera-path/feature-camera-orientation";
import { slots as depthOfField } from "@camera-path/feature-depth-of-field";
import { slots as lidar } from "@camera-path/feature-lidar";
import { slots as playback } from "@camera-path/feature-playback";
import { slots as speed } from "@camera-path/feature-speed-track";
import { slots as trajectory } from "@camera-path/feature-trajectory";
import { Slot, SlotProvider } from "@camera-path/slots";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EditorTestHost } from "./editor-host";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("exposes route removal but no timeline authoring commands to an editor", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json(
      { segments: [{ id: "route" }] },
      { headers: { ETag: '"1"' } },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <EditorTestHost
        projectId="timeline-command-probe"
        selectedObjectId={trajectoryObjectId}
      >
        <SlotProvider
          features={[
            aim,
            orientation,
            depthOfField,
            lidar,
            playback,
            speed,
            trajectory,
          ]}
        >
          <CommandsProvider>
            <Slot name="project.commands" />
          </CommandsProvider>
        </SlotProvider>
      </EditorTestHost>
    </QueryClientProvider>,
  );
  try {
    const search = await screen.findByRole("combobox");
    fireEvent.focus(search);
    expect(
      (await screen.findAllByRole("option")).map((item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(["Trajectory: Remove"]);
    fireEvent.change(search, { target: { value: "keyframe" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(
      fetch.mock.calls.every(([, options]) => options?.method === "GET"),
    ).toBe(true);
  } finally {
    view.unmount();
    client.clear();
  }
});
