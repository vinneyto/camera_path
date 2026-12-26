// @vitest-environment happy-dom
import { SlotProvider } from "@camera-path/slots";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobileNavigation } from "./mobile-navigation";

vi.mock("next/navigation", () => ({ usePathname: () => "/library/cloud" }));
vi.mock("@camera-path/api/identity/use-confirmed-editor-session", () => ({
  useConfirmedEditorSession: () => null,
}));
vi.mock("./inference-worker-indicator", () => ({
  InferenceWorkerIndicator: () => null,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount({ width = 320, defaultFontSize = 16 } = {}) {
  const queries = new Map<number, EventTarget & { matches: boolean }>();
  vi.stubGlobal("matchMedia", (query: string) => {
    const [, value, unit] = /^\(min-width: (\d+)(px|rem)\)$/.exec(query)!;
    const threshold = Number(value) * (unit === "rem" ? defaultFontSize : 1);
    let media = queries.get(threshold);
    if (!media) {
      media = Object.assign(new EventTarget(), { matches: width >= threshold });
      queries.set(threshold, media);
    }
    return media;
  });
  const resize = (nextWidth: number) =>
    act(() => {
      width = nextWidth;
      for (const [threshold, media] of queries) {
        const matches = width >= threshold;
        if (media.matches === matches) continue;
        media.matches = matches;
        media.dispatchEvent(Object.assign(new Event("change"), { matches }));
      }
    });
  render(
    <SlotProvider
      features={[{ profile: { account: [() => <p>Current account</p>] } }]}
    >
      <MobileNavigation />
    </SlotProvider>,
  );
  return { resize };
}

it("opens the dropdown, highlights the current section and closes after navigation", async () => {
  mount();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  expect(
    await screen.findByRole("dialog", { name: "Navigation" }),
  ).toBeTruthy();
  expect(document.activeElement).toBe(
    screen.getByRole("link", { name: "Projects" }),
  );
  const library = screen.getByRole("link", { name: "Library" });
  expect(library.getAttribute("aria-current")).toBe("page");
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).not.toContain("/sift");
  fireEvent.click(library);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("opens the shared profile from the dropdown and returns to navigation after closing it", async () => {
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Profile & settings" }),
  );
  expect(
    await screen.findByRole("dialog", { name: "Profile & settings" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  expect(screen.getByRole("region", { name: "Profile" }).textContent).toBe(
    "Current account",
  );
  fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
  expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
});

it("offers only the jobs list in mobile navigation and closes on selection", async () => {
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  const jobs = await screen.findByRole("link", { name: "Jobs" });
  expect(jobs.getAttribute("href")).toBe("/jobs");
  expect(screen.getAllByRole("link", { name: "Jobs" })).toHaveLength(1);
  fireEvent.click(jobs);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the dropdown open until the shell breakpoint at an enlarged default font size", async () => {
  const { resize } = mount({ width: 750, defaultFontSize: 20 });
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  await screen.findByRole("dialog", { name: "Navigation" });
  resize(780);
  expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
  resize(960);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("returns focus to the Profile & settings opener on Escape after resizing within mobile CSS widths", async () => {
  const { resize } = mount({ width: 750, defaultFontSize: 20 });
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  const opener = await screen.findByRole("button", {
    name: "Profile & settings",
  });
  fireEvent.click(opener);
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  resize(780);
  const back = screen.getByRole("button", {
    name: "Back to settings sections",
  });
  fireEvent.keyDown(back, { key: "Escape" });
  expect(
    screen.queryByRole("dialog", { name: "Profile & settings" }),
  ).toBeNull();
  expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it("keeps settings open when its mobile navigation trigger moves offscreen", async () => {
  const { resize } = mount();
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Profile & settings" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  for (const wide of [true, false]) {
    resize(wide ? 800 : 320);
    expect(
      screen.getByRole("dialog", { name: "Profile & settings" }),
    ).toBeTruthy();
    expect(
      wide
        ? screen.getByRole("tab", { name: "Profile", selected: true })
        : screen.getByRole("button", { name: "Back to settings sections" }),
    ).toBeTruthy();
  }
});
