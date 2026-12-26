// @vitest-environment happy-dom
import { SlotProvider } from "@camera-path/slots";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobileNavigation } from "./mobile-navigation";

vi.mock("next/navigation", () => ({ usePathname: () => "/library/cloud" }));
vi.mock("./inference-worker-indicator", () => ({
  InferenceWorkerIndicator: () => null,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  const desktop = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => desktop);
  const resize = (matches: boolean) =>
    act(() => {
      desktop.matches = matches;
      desktop.dispatchEvent(Object.assign(new Event("change"), { matches }));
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

it("closes the mobile dropdown when switching to a desktop width", async () => {
  const { resize } = mount();
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  await screen.findByRole("dialog", { name: "Navigation" });
  resize(true);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps settings open when its mobile navigation trigger moves offscreen", async () => {
  const { resize } = mount();
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Profile & settings" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  for (const matches of [true, false]) {
    resize(matches);
    expect(
      screen.getByRole("dialog", { name: "Profile & settings" }),
    ).toBeTruthy();
    expect(
      matches
        ? screen.getByRole("tab", { name: "Profile", selected: true })
        : screen.getByRole("button", { name: "Back to settings sections" }),
    ).toBeTruthy();
  }
});
