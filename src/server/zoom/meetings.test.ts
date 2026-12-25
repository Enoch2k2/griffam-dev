import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { moveZoomMeeting, cancelZoomMeeting, createZoomMeeting, getZoomMeeting, readZoomConfig } from "./meetings";
const config = { accountId: "account", clientId: "client", clientSecret: "secret", hostUserId: "host" };
const slot = { id: "booking-1", start: "2026-12-01T15:00:00Z", end: "2026-12-01T15:30:00Z" };
const meeting = { id: 12345678901, host_id: "host", type: 2, agenda: "GriffamDev booking booking-1", start_time: slot.start, duration: 30, join_url: "https://us02web.zoom.us/j/12345678901?pwd=participant", start_url: "SECRET-HOST-URL" };
const fetcher = vi.fn();
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { fetcher.mockReset(); vi.stubGlobal("fetch", fetcher); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it("reads complete private config only", () => {
  for (const key of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_HOST_USER_ID"]) vi.stubEnv(key, "");
  expect(readZoomConfig()).toBeNull();
  vi.stubEnv("ZOOM_ACCOUNT_ID", "account"); vi.stubEnv("ZOOM_CLIENT_ID", "client"); vi.stubEnv("ZOOM_CLIENT_SECRET", "secret"); vi.stubEnv("ZOOM_HOST_USER_ID", "host");
  expect(readZoomConfig()).toEqual(config);
});
it("creates a unique private scheduled meeting and returns only its participant URL", async () => {
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response(meeting));
  expect(await createZoomMeeting(config, slot)).toEqual({ id: "12345678901", joinUrl: meeting.join_url });
  const body = JSON.parse(fetcher.mock.calls[1][1].body);
  expect(body).toMatchObject({ type: 2, agenda: "GriffamDev booking booking-1", start_time: "2026-12-01T09:00:00", timezone: "America/Chicago", duration: 30, settings: { use_pmi: false, waiting_room: true, join_before_host: false, auto_recording: "none" } });
  expect(body.password).toHaveLength(10);
  expect(fetcher.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
});
it("uses Central Daylight Time for summer Zoom bookings", async () => {
  const summerSlot = { id: "booking-summer", start: "2026-07-01T15:00:00Z", end: "2026-07-01T15:30:00Z" };
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response({ ...meeting, agenda: "GriffamDev booking booking-summer", start_time: summerSlot.start }));
  await createZoomMeeting(config, summerSlot);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ start_time: "2026-07-01T10:00:00", timezone: "America/Chicago" });
});
it("never retries an ambiguous create or leaks provider errors", async () => {
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockRejectedValueOnce(new Error("secret-token"));
  await expect(createZoomMeeting(config, slot)).rejects.toThrow("Zoom meeting could not be verified");
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it("recovers only the expected host, booking marker, time, duration and meeting ID", async () => {
  for (const change of [{}, { host_id: "other" }, { agenda: "other" }, { start_time: "2026-12-02T15:00:00Z" }, { duration: 60 }, { id: 12345678902 }, { join_url: "https://evil.example/j/12345678901" }, { type: 3 }]) {
    fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response({ ...meeting, ...change }));
    const result = getZoomMeeting(config, "12345678901", slot);
    if (Object.keys(change).length) await expect(result).rejects.toThrow("Zoom meeting could not be verified");
    else await expect(result).resolves.toEqual({ id: "12345678901", joinUrl: meeting.join_url });
  }
});
it("stops on failed credentials without attempting meeting creation", async () => {
  fetcher.mockResolvedValueOnce(response({ error: "private detail" }, 401));
  await expect(createZoomMeeting(config, slot)).rejects.toThrow("Zoom meeting could not be verified");
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("cancels a Zoom meeting and treats an already-missing meeting as success", async () => {
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(new Response(null, { status: 204 }));
  await expect(cancelZoomMeeting(config, "12345678901")).resolves.toBeUndefined();
  expect(fetcher.mock.calls[1][0]).toBe("https://api.zoom.us/v2/meetings/12345678901");
  expect(fetcher.mock.calls[1][1].method).toBe("DELETE");
  fetcher.mockReset().mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response({}, 404));
  await expect(cancelZoomMeeting(config, "12345678901")).resolves.toBeUndefined();
});
it("rejects invalid meeting IDs and unverified cancellation responses", async () => {
  await expect(cancelZoomMeeting(config, "not-a-meeting")).rejects.toThrow("Zoom meeting could not be verified");
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response({}, 500));
  await expect(cancelZoomMeeting(config, "12345678901")).rejects.toThrow("Zoom meeting could not be verified");
});

it("moves the marked Zoom meeting once and verifies the same participant link on retry", async () => {
  const target = { ...slot, start: "2027-07-01T15:00:00Z", end: "2027-07-01T15:30:00Z" };
  const moved = { ...meeting, start_time: target.start };
  const run = () => moveZoomMeeting(config, String(meeting.id), meeting.join_url, slot, target);
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response(meeting))
    .mockResolvedValueOnce(new Response(null, { status: 204 })).mockRejectedValueOnce(new Error("lost read"));
  await expect(run()).rejects.toThrow("could not be verified");
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toMatchObject({ start_time: "2027-07-01T10:00:00", duration: 30 });
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response(moved));
  await run();
  fetcher.mockResolvedValueOnce(response({ access_token: "token" })).mockResolvedValueOnce(response({ ...meeting, agenda: "other" }));
  await expect(run()).rejects.toThrow("could not be verified");
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "PATCH")).toHaveLength(1);
});

it("distinguishes authorization, initial read and readback failures without leaking provider data", async () => {
  const target = { ...slot, start: "2027-07-01T15:00:00Z", end: "2027-07-01T15:30:00Z" };
  const run = () => moveZoomMeeting(config, String(meeting.id), meeting.join_url, slot, target);
  const token = () => response({ access_token: "private" });
  fetcher.mockResolvedValueOnce(response({ message: "private" }, 401));
  await expect(run()).rejects.toMatchObject({ phase: "auth", reason: "http_401" });
  fetcher.mockResolvedValueOnce(token()).mockResolvedValueOnce(response({ code: 4711, message: "private" }, 400));
  await expect(run()).rejects.toMatchObject({ phase: "read", reason: "missing_read_scope" });
  fetcher.mockResolvedValueOnce(token()).mockResolvedValueOnce(response({ message: "private" }, 403));
  await expect(run()).rejects.toMatchObject({ phase: "read", reason: "http_403" });
  fetcher.mockResolvedValueOnce(token()).mockResolvedValueOnce(response({ ...meeting, host_id: "another" }));
  await expect(run()).rejects.toMatchObject({ phase: "read", reason: "host" });
  fetcher.mockResolvedValueOnce(token()).mockResolvedValueOnce(response({ ...meeting, agenda: "another" }));
  await expect(run()).rejects.toMatchObject({ phase: "read", reason: "agenda" });
  expect(fetcher.mock.calls.some(([, init]) => init.method === "PATCH")).toBe(false);
  fetcher.mockResolvedValueOnce(token()).mockResolvedValueOnce(response(meeting))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(response({ ...meeting, start_time: target.start, join_url: meeting.join_url + "different" }));
  await expect(run()).rejects.toMatchObject({ phase: "verify", reason: "link_changed" });
});
