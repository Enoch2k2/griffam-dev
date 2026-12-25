import { afterEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BookingManagement } from "./booking-management";
import { AdminReschedule } from "./admin-reschedule";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
const original = { start: "2030-03-08T16:00:00Z", end: "2030-03-08T16:30:00Z", revision: 3 };
const target = { start: "2030-03-12T16:00:00Z", end: "2030-03-12T16:30:00Z" };
const availability = { slots: [target], bookingEnabled: true };
const button = (name: string | RegExp) => screen.findByRole("button", { name });
afterEach(() => { vi.unstubAllGlobals(); refresh.mockReset(); });

it("reviews Central and local times, keeps the original without a write, and retries the exact request", async () => {
  const token = "B".repeat(43);
  window.history.replaceState(null, "", "/booking/manage#token=" + token);
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ booking: {
    ...original, status: "confirmed", cancellable: true, timeZone: "America/New_York",
  } })).mockResolvedValueOnce(Response.json(availability)).mockResolvedValueOnce(Response.json(availability))
    .mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce(Response.json({ status: "rescheduled" }));
  vi.stubGlobal("fetch", fetcher);
  render(<BookingManagement />);
  const user = userEvent.setup();
  await user.click(await button("Reschedule"));
  (await button(/^Review /)).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByText(/March 8.*10:00 AM CST/)).toBeVisible();
  expect(screen.getByText(/11:00 AM CDT/)).toBeVisible();
  expect(screen.getAllByText(/America\/New York/).length).toBeGreaterThan(1);
  await user.click(await button("Keep current time"));
  expect(fetcher).toHaveBeenCalledTimes(2);
  await user.click(await button("Reschedule"));
  await user.click(await button(/^Review /));
  await user.click(await button("Confirm new time"));
  expect(screen.queryByText("Cancel this call")).toBeNull();
  await user.click(await button("Check time change"));
  expect(fetcher.mock.calls[3][0]).toBe("/api/booking/reschedule");
  expect(JSON.parse(fetcher.mock.calls[3][1].body)).toEqual({ token, revision: 3, requestId: expect.any(String), start: target.start });
  expect(fetcher.mock.calls[4][1].body).toBe(fetcher.mock.calls[3][1].body);
  expect(await screen.findByText(/Call rescheduled/)).toBeVisible();
});

it("restores an owner move and retries only its existing request", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ status: "pending" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ status: "rescheduled" }));
  vi.stubGlobal("fetch", fetcher);
  render(<AdminReschedule id="booking" {...original} pendingMove={{ ...target, revision: 3, requestId: "saved", stage: "Zoom verification" }} />);
  expect(screen.getByText(/Zoom verification/)).toBeVisible();
  expect(screen.queryByText("Cancel booking")).toBeNull();
  await userEvent.click(await button("Check time change"));
  expect(refresh).not.toHaveBeenCalled();
  await userEvent.click(await button("Check time change"));
  expect(fetcher.mock.calls[0][0]).toBe("/api/admin/bookings/reschedule");
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ id: "booking", requestId: "saved", revision: 3, start: target.start });
  expect(refresh).toHaveBeenCalledOnce();
});

it("keeps the original booking manageable after a confirmed pre-write configuration failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(availability))
    .mockResolvedValueOnce(Response.json({ status: "configuration", error: "Enable meeting:read:meeting:admin" }, { status: 503 })));
  render(<AdminReschedule id="booking" {...original} />);
  await userEvent.click(await button("Reschedule"));
  await userEvent.click(await button(/^Review /));
  await userEvent.click(await button("Confirm new time"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Enable meeting:read:meeting:admin");
  expect(await button("Cancel booking")).toBeVisible();
  expect(screen.queryByText("Check time change")).toBeNull();
});
