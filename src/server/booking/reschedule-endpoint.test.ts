import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientReschedule, ownerReschedule } from "./reschedule-endpoint";
const mocks = vi.hoisted(() => ({ access: vi.fn(), move: vi.fn() }));
vi.mock("@/server/auth/access", () => ({ getAdminAccess: mocks.access }));
vi.mock("@/server/db", () => ({ getDatabase: () => ({}) }));
vi.mock("./readiness", () => ({ readBookingRuntime: async () => ({}) }));
vi.mock("./request-budget", () => ({ takeBookingRequest: async () => true }));
vi.mock("./reschedule", () => ({ rescheduleBooking: mocks.move }));

const id = "123e4567-e89b-42d3-a456-426614174000";
const token = "A".repeat(43);
const move = { revision: 2, requestId: id, start: "2030-03-12T16:00:00Z" };
function request(actor: object, origin = "https://example.com") {
  return new Request("https://example.com", { method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ ...move, ...actor }) });
}
beforeEach(() => {
  vi.stubEnv("BETTER_AUTH_URL", "https://example.com");
  mocks.access.mockReset().mockResolvedValue({ status: "authorized" });
  mocks.move.mockReset().mockResolvedValue({ status: "rescheduled" });
});
afterEach(() => vi.unstubAllEnvs());

it("keeps client and owner authority separate and rejects cross-origin writes", async () => {
  mocks.access.mockResolvedValueOnce({ status: "unauthenticated" });
  expect((await ownerReschedule(request({ id }))).status).toBe(403);
  expect((await clientReschedule(request({ token }, "https://elsewhere.test"))).status).toBe(403);
  for (const bad of [{ id }, { token, id }, { token, start: "yesterday" }, { token, revision: -1 }])
    expect((await clientReschedule(request(bad))).status).toBe(400);
  expect(mocks.move).not.toHaveBeenCalled();
});

it("uses the authenticated owner or client token and returns private pending and cutoff responses", async () => {
  expect((await ownerReschedule(request({ id }))).status).toBe(200);
  expect(mocks.move).toHaveBeenCalledWith({}, { ownerBookingId: id }, move, {});
  mocks.move.mockResolvedValueOnce({ status: "pending" }).mockResolvedValueOnce({ status: "cutoff" });
  const result = await clientReschedule(request({ token }));
  expect(result.status).toBe(202);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(mocks.move).toHaveBeenCalledWith({}, { token }, move, {});
  expect((await clientReschedule(request({ token }))).status).toBe(409);
});
