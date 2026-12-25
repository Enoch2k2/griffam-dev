import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase } from "../../src/server/db/connection";
import { pendingMoves } from "../../src/server/booking/pending-moves";
import { ZoomMoveError, ZoomMoveRejected } from "../../src/server/zoom/meetings";
import { rescheduleBooking } from "../../src/server/booking/reschedule";
import { drainEmail } from "../../src/server/email/worker";
import { recoverReservation } from "../../src/server/booking/confirmation";
import { cancelOwnerBooking, readManagedBooking, type ManagementRuntime } from "../../src/server/booking/management";
import { createBookingManagementToken } from "../../src/server/booking/management-token";
import { holdReplacement, holdReservation, reservationBusy } from "../../src/server/booking/reservations";
import { saveSettings } from "../../src/server/booking/settings";
import { initialSettings, candidateSlots } from "../../src/features/booking/availability";
const testURL = process.env.TEST_DATABASE_URL;
if (process.env.CI && !testURL) throw new Error("CI requires TEST_DATABASE_URL");
describe.skipIf(!testURL)("reservation concurrency", () => {
  let control: Pool;
  let database: ReturnType<typeof createDatabase>;
  let slots: ReturnType<typeof candidateSlots>;
  const name = `griffamdev_reservations_${randomUUID().replaceAll("-", "")}`;
  const empty = async () => [];
  const input = (index = 0) => ({ id: randomUUID(), start: slots[index].start, name: "Test Client", email: "client@example.com", timeZone: "America/Chicago", notes: "Project planning" });
  beforeAll(async () => {
    const url = new URL(testURL!);
    if (!url.pathname.endsWith("_test")) throw new Error("Use a dedicated _test database.");
    control = new Pool({ connectionString: testURL });
    await control.query(`CREATE DATABASE "${name}"`);
    url.pathname = `/${name}`; database = createDatabase(url.toString());
    await migrate(database.db, { migrationsFolder: "./drizzle" });
    await migrate(database.db, { migrationsFolder: "./drizzle" });
    await saveSettings(database.db, initialSettings);
    // Additional day avoids a test racing the 24-hour boundary.
    const candidates = candidateSlots(initialSettings, new Date(Date.now() + 86400000).toISOString(), 20, []);
    const fullDay = candidates.find(slot => candidates.filter(other => other.date === slot.date).length >= 8)!.date;
    slots = candidates.filter(slot => slot.date === fullDay);
  });
  beforeEach(async () => { await database.pool.query("truncate email_job, booking_reservation"); });
  afterAll(async () => {
    await database?.pool.end();
    if (control) { await control.query(`DROP DATABASE IF EXISTS "${name}"`); await control.end(); }
  });
  it("serializes competing visitors and excludes adjacent calls inside the buffer", async () => {
    const results = await Promise.all([holdReservation(database.db, input(), empty), holdReservation(database.db, input(), empty)]);
    expect(results.map(result => result.status).sort()).toEqual(["held", "unavailable"]);
    expect((await holdReservation(database.db, input(1), empty)).status).toBe("unavailable");
    expect((await holdReservation(database.db, input(2), empty)).status).toBe("held");
  });
  it("handles duplicate submissions without extending their hold or accepting altered details", async () => {
    const value = input();
    const first = await holdReservation(database.db, value, empty);
    const again = await holdReservation(database.db, value, empty);
    expect(first.status).toBe("held"); expect(again.status).toBe("existing");
    if (first.status === "held" && again.status === "existing") expect(again.expiresAt).toBe(first.expiresAt);
    expect((await holdReservation(database.db, { ...value, email: "other@example.com" }, empty)).status).toBe("id_conflict");
  });
  it("fails closed on provider errors, busy intervals, notice and horizon violations", async () => {
    const value = input();
    await expect(holdReservation(database.db, value, async () => { throw new Error("provider unavailable"); })).rejects.toThrow("provider unavailable");
    expect((await database.pool.query("select count(*) from booking_reservation")).rows[0].count).toBe("0");
    expect((await holdReservation(database.db, value, async () => [{ start: slots[0].start, end: slots[0].end }])).status).toBe("unavailable");
    const provider = vi.fn(empty);
    expect((await holdReservation(database.db, { ...value, start: "2020-01-01T15:00:00Z" }, provider)).status).toBe("unavailable");
    expect((await holdReservation(database.db, { ...value, start: "2099-01-01T15:00:00Z" }, provider)).status).toBe("unavailable");
    expect(provider).not.toHaveBeenCalled();
  });
  it("releases expired holds but never automatically releases uncertain provisioning", async () => {
    const value = input(); await holdReservation(database.db, value, empty);
    await database.pool.query("update booking_reservation set expires_at = now() - interval '1 minute'");
    expect(await reservationBusy(database.db, new Date(slots[0].start), new Date(slots[2].end))).toEqual([]);
    expect((await holdReservation(database.db, value, empty)).status).toBe("expired");
    expect((await holdReservation(database.db, input(), empty)).status).toBe("held");
    await database.pool.query("update booking_reservation set status = 'needs_review', expires_at = now() - interval '1 minute' where status = 'held'");
    expect((await holdReservation(database.db, input(), empty)).status).toBe("unavailable");
    expect(await reservationBusy(database.db, new Date(slots[0].start), new Date(slots[2].end))).toHaveLength(1);
  });
  it("enforces a persistent per-email limit and a database overlap constraint", async () => {
    for (const i of [0, 2, 4]) expect((await holdReservation(database.db, input(i), empty)).status).toBe("held");
    expect((await holdReservation(database.db, input(6), empty)).status).toBe("limited");
    await expect(database.pool.query("insert into booking_reservation (id, request_hash, name, email, time_zone, notes, starts_at, ends_at, occupied_until, status, expires_at, created_at) select $1, request_hash, name, email, time_zone, notes, starts_at, ends_at, occupied_until, status, expires_at, created_at from booking_reservation limit 1", [randomUUID()])).rejects.toMatchObject({ code: "23P01" });
  });

  async function confirmed() {
    const booking = input();
    const capability = createBookingManagementToken();
    await holdReservation(database.db, booking, empty);
    await database.pool.query(`update booking_reservation set status='confirmed', confirmed_at=now(),
      zoom_meeting_id='123456789', zoom_join_url='https://zoom.us/j/123456789', google_event_id='event',
      management_token_hash=$1, management_token_expires_at=ends_at where id=$2`, [capability.hash, booking.id]);
    return {
      owner: { ownerBookingId: booking.id }, client: { token: capability.token },
      move: { revision: 0, requestId: randomUUID(), start: slots[4].start },
    };
  }

  const runtime = { email: { origin: "https://example.com", from: "from@example.com", owner: "owner@example.com" } } as ManagementRuntime;
  const providers = () => ({
    readBusy: vi.fn(async () => [] as { start: string; end: string }[]),
    moveCalendarEvent: vi.fn(), moveZoomMeeting: vi.fn(), scheduleBookingEmails: vi.fn(),
  });

  it("releases only a first denied read and never releases a move after an ambiguous write", async () => {
    const { client, move } = await confirmed();
    const deps = providers();
    const denied = new ZoomMoveError("read", "missing_read_scope");
    deps.moveZoomMeeting.mockRejectedValueOnce(denied).mockRejectedValueOnce(new Error("timeout")).mockRejectedValueOnce(denied);
    const run = (request: typeof move) => rescheduleBooking(database.db, client, request, runtime, deps);
    expect((await run(move)).status).toBe("configuration");
    expect(await readManagedBooking(database.db, client.token)).toMatchObject({ revision: 0, cancellable: true, pendingMove: undefined });
    const next = { ...move, requestId: randomUUID() };
    expect((await run(next)).status).toBe("pending");
    expect((await run(next)).status).toBe("pending");
    expect(await reservationBusy(database.db, new Date(slots[0].start), new Date(slots[6].end))).toHaveLength(2);
    expect(deps.moveCalendarEvent).not.toHaveBeenCalled();
    expect(deps.scheduleBookingEmails).not.toHaveBeenCalled();
  });

  it("shows owners which Zoom check failed without disclosing diagnostics to clients", async () => {
    const { owner, client, move } = await confirmed();
    const deps = providers();
    deps.moveZoomMeeting.mockRejectedValueOnce(new ZoomMoveError("verify", "time"));
    expect((await rescheduleBooking(database.db, client, move, runtime, deps)).status).toBe("pending");
    const pending = await pendingMoves(database.db, [owner.ownerBookingId]);
    expect(pending.get(owner.ownerBookingId)?.stage).toBe("Zoom · verify time");
    expect((await readManagedBooking(database.db, client.token))?.pendingMove).not.toHaveProperty("stage");
    expect(deps.moveCalendarEvent).not.toHaveBeenCalled();
  });

  it("reconciles interrupted moves once and replaces the reminder and management link", async () => {
    const { owner, client, move } = await confirmed();
    const deps = providers();
    const run = () => rescheduleBooking(database.db, owner, move, runtime, deps);
    deps.moveZoomMeeting.mockRejectedValueOnce(new Error("lost Zoom response"));
    deps.moveCalendarEvent.mockRejectedValueOnce(new Error("lost Calendar response"));
    expect((await run()).status).toBe("pending");
    expect(await readManagedBooking(database.db, client.token)).toMatchObject({ cancellable: false, pendingMove: move });
    expect((await recoverReservation(database.db, { id: "move-" + move.requestId, action: "release", acknowledged: true }, runtime)).status).toBe("conflict");
    expect((await run()).status).toBe("pending");
    expect(await reservationBusy(database.db, new Date(slots[0].start), new Date(slots[6].end))).toHaveLength(2);
    expect((await run()).status).toBe("rescheduled");
    expect((await run()).status).toBe("rescheduled");
    expect(deps.scheduleBookingEmails).toHaveBeenCalledTimes(1);
    expect(deps.readBusy).toHaveBeenCalledTimes(2);
    expect(await readManagedBooking(database.db, client.token)).toBeNull();
    const jobs = (await database.pool.query("select * from email_job")).rows;
    expect(jobs).toHaveLength(3);
    const reminder = jobs.find(j => j.kind === "booking-reminder");
    expect(reminder.id).toBe("booking-reminder/" + owner.ownerBookingId + "/1");
    expect(reminder.available_at.getTime()).toBe(Date.parse(move.start) - 86400000);
    const notice = jobs.find(j => j.kind === "booking-confirmation").payload.text;
    expect(notice).toContain("Previous time:");
    const token = notice.split("#token=")[1].slice(0, 43);
    expect(await readManagedBooking(database.db, token)).toMatchObject({ start: new Date(move.start).toISOString() });
    const send = vi.fn().mockResolvedValue({ status: "accepted", id: "ok" });
    await drainEmail(database.db, "key", send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify((await database.pool.query("select payload from email_job where status='accepted'")).rows)).not.toContain(token);
  });

  it("preserves client links, excludes concurrent writers and suppresses reclaimed stale emails", async () => {
    const { client, move, owner } = await confirmed();
    const deps = providers();
    const run = () => rescheduleBooking(database.db, client, move, runtime, deps);
    const nested: string[] = [];
    deps.moveZoomMeeting.mockImplementationOnce(async () => { nested.push((await run()).status); });
    expect((await run()).status).toBe("rescheduled");
    expect(nested).toEqual(["pending"]);
    expect((await readManagedBooking(database.db, client.token))?.start).toBe(new Date(move.start).toISOString());
    await database.pool.query("update email_job set status='processing', lease_until=now()-interval '1 minute', id=$1 where kind='booking-reminder'", ["booking-reminder/" + owner.ownerBookingId]);
    const send = vi.fn().mockResolvedValue({ status: "accepted", id: "ok" });
    await drainEmail(database.db, "key", send);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await database.pool.query("select status from email_job where kind='booking-reminder'")).rows[0].status).toBe("cancelled");
  });

  it("releases a first rejected Zoom write but retains both times after any uncertainty", async () => {
    const { client, move } = await confirmed();
    const deps = providers();
    deps.moveZoomMeeting.mockRejectedValueOnce(new ZoomMoveRejected()).mockRejectedValueOnce(new Error("timeout")).mockRejectedValueOnce(new ZoomMoveRejected());
    expect((await rescheduleBooking(database.db, client, move, runtime, deps)).status).toBe("unavailable");
    const retry = { ...move, requestId: randomUUID() };
    for (let i = 0; i < 2; i++) expect((await rescheduleBooking(database.db, client, retry, runtime, deps)).status).toBe("pending");
    expect(await reservationBusy(database.db, new Date(slots[0].start), new Date(slots[6].end))).toHaveLength(2);
    expect(deps.moveCalendarEvent).not.toHaveBeenCalled();
  });

  it("releases a newly busy target before either write and never treats expiry as success", async () => {
    const { client, move } = await confirmed();
    const deps = providers();
    deps.readBusy.mockResolvedValueOnce([]).mockResolvedValueOnce([slots[4]]);
    expect((await rescheduleBooking(database.db, client, move, runtime, deps)).status).toBe("unavailable");
    expect((await rescheduleBooking(database.db, client, move, runtime, deps)).status).toBe("conflict");
    const next = { ...move, requestId: randomUUID() };
    await holdReplacement(database.db, client, next, empty);
    await database.pool.query("update booking_reservation set expires_at=now()-interval '1 minute' where replacement_for is not null");
    expect((await rescheduleBooking(database.db, client, next, runtime, deps)).status).toBe("conflict");
    expect(deps.moveZoomMeeting).not.toHaveBeenCalled();
  });

  it("protects both slots and their buffers and replays the same move without extending it", async () => {
    const { owner, client, move } = await confirmed();
    const held = await holdReplacement(database.db, client, move, empty);
    expect(held.status).toBe("held");
    expect(await holdReplacement(database.db, client, move, empty)).toEqual({ ...held, status: "existing", state: "held" });
    expect((await holdReplacement(database.db, owner, { ...move, start: slots[6].start }, empty)).status).toBe("conflict");
    for (const i of [0, 1, 3, 4, 5]) expect((await holdReservation(database.db, input(i), empty)).status).toBe("unavailable");
    await database.pool.query("update booking_reservation set expires_at=now()-interval '1 minute' where replacement_for is not null");
    expect((await holdReservation(database.db, input(4), empty)).status).toBe("held");
    expect((await database.pool.query("select status from booking_reservation where id=$1", [owner.ownerBookingId])).rows[0].status).toBe("confirmed");
  });

  it("rejects invalid capabilities, stale revisions, provider conflicts and late client requests", async () => {
    const { owner, client, move } = await confirmed();
    const fetchBusy = vi.fn(empty);
    expect((await holdReplacement(database.db, { token: "X".repeat(43) }, move, fetchBusy)).status).toBe("invalid");
    expect((await holdReplacement(database.db, client, { ...move, revision: 1 }, fetchBusy)).status).toBe("conflict");
    expect(fetchBusy).not.toHaveBeenCalled();
    expect((await holdReplacement(database.db, client, move, async () => [slots[4]])).status).toBe("unavailable");
    await database.pool.query(`update booking_reservation set starts_at=now()+interval '2 hours',
      ends_at=now()+interval '150 minutes', occupied_until=now()+interval '3 hours'`);
    expect((await holdReplacement(database.db, client, move, empty)).status).toBe("cutoff");
    expect((await holdReplacement(database.db, owner, move, empty)).status).toBe("held");
  });

  it("serializes two moves and prevents cancellation while a replacement is held", async () => {
    const { owner, client, move } = await confirmed();
    const results = await Promise.all([
      holdReplacement(database.db, owner, move, empty),
      holdReplacement(database.db, client, { ...move, requestId: randomUUID(), start: slots[6].start }, empty),
    ]);
    expect(results.map(r => r.status).sort()).toEqual(["conflict", "held"]);
    const deps = { cancelCalendarEvent: vi.fn(), cancelZoomMeeting: vi.fn() };
    expect((await cancelOwnerBooking(database.db, owner.ownerBookingId, {} as never, deps)).status).toBe("conflict");
    expect(deps.cancelZoomMeeting).not.toHaveBeenCalled();
    expect(deps.cancelCalendarEvent).not.toHaveBeenCalled();
  });

  it("allows only one winner when a new visitor and a move request the same time", async () => {
    const { client, move } = await confirmed();
    const results = await Promise.all([
      holdReplacement(database.db, client, move, empty),
      holdReservation(database.db, input(4), empty),
    ]);
    expect(results.map(r => r.status).sort()).toEqual(["held", "unavailable"]);
  });
});
