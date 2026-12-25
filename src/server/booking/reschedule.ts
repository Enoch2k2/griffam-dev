import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { NOTICE_HOURS } from "@/features/booking/availability";
import type { Database } from "@/server/db/connection";
import { bookingReservation as table } from "@/server/db/schema";
import { readBusy } from "@/server/calendar/google";
import { moveCalendarEvent } from "@/server/calendar/events";
import { moveZoomMeeting, ZoomMoveError, ZoomMoveRejected } from "@/server/zoom/meetings";
import { enqueueBookingEmails, suppressBookingEmails } from "@/server/email/booking";
import { scheduleBookingEmails } from "@/server/email/immediate";
import type { ManagementRuntime } from "./management";
import { createBookingManagementToken, hashBookingManagementToken } from "./management-token";
import { checkSlot, holdReplacement, lockSchedule, type MoveActor, type MoveRequest } from "./reservations";

const defaults = { readBusy, moveZoomMeeting, moveCalendarEvent, scheduleBookingEmails };
type Row = typeof table.$inferSelect;
const range = (row: Row) => ({ start: row.startsAt.toISOString(), end: row.endsAt.toISOString() });
const pending = { status: "pending" } as const;
const completed = { status: "rescheduled" } as const;
const conflict = { status: "conflict" } as const;

async function claimMove(db: Database, id: string, actor: MoveActor, proposed: string, busy: Parameters<typeof holdReplacement>[3]) {
  return db.transaction(async tx => {
    await lockSchedule(tx);
    const [move] = await tx.select().from(table).where(eq(table.id, id)).for("update");
    if (!move?.replacementFor) return conflict;
    const [original] = await tx.select().from(table).where(eq(table.id, move.replacementFor)).for("update");
    if (move.status === "cancelled") {
      return move.lastError === "move_completed" && original?.status === "confirmed"
        && original.revision === move.revision + 1 ? completed : conflict;
    }
    if (original?.status !== "confirmed" || original.revision !== move.revision) return conflict;
    if (move.status === "held") {
      const slot = await checkSlot(tx, proposed, busy, id);
      const notice = "token" in actor ? NOTICE_HOURS * 3600000 : 0;
      if (!slot || move.expiresAt <= slot.checkedAt || original.startsAt <= slot.checkedAt ||
        original.startsAt.getTime() - slot.checkedAt.getTime() < notice) {
        await tx.update(table).set({ status: "cancelled" }).where(eq(table.id, id));
        return { status: slot ? "cutoff" : "unavailable" } as const;
      }
    } else if (move.status !== "needs_review" &&
        !(move.status === "provisioning" && move.provisioningAt && move.provisioningAt.getTime() < Date.now() - 300000)) {
      return pending;
    }
    // Recovery must reconcile the existing invitation, which may now occupy the target.
    const token = randomUUID();
    await tx.update(table).set({ status: "provisioning", provisioningAt: sql`clock_timestamp()`, provisioningToken: token })
      .where(eq(table.id, id));
    return { status: "claimed", original, move, token } as const;
  });
}

export async function rescheduleBooking(db: Database, actor: MoveActor, request: MoveRequest,
  runtime: ManagementRuntime, overrides: Partial<typeof defaults> = {}) {
  const deps = { ...defaults, ...overrides };
  const busy = (start: string, end: string) => deps.readBusy(runtime.calendar, runtime.refreshToken, start, end);
  const hold = await holdReplacement(db, actor, request, busy);
  if (hold.status !== "held" && hold.status !== "existing") return hold;
  const claim = await claimMove(db, hold.id, actor, request.start, busy);
  if (claim.status !== "claimed") return claim;
  const { original, move, token } = claim;
  const owned = and(eq(table.id, move.id), eq(table.status, "provisioning"), eq(table.provisioningToken, token));
  const { id } = original;
  const before = { id, ...range(original), joinUrl: original.zoomJoinUrl! };
  const target = { id, ...range(move) };
  let stage = "zoom";
  try {
    await deps.moveZoomMeeting(runtime.zoom, original.zoomMeetingId!, before.joinUrl, before, target);
    stage = "calendar";
    const [current] = await db.select({ id: table.id }).from(table).where(owned);
    if (!current) return pending;
    await deps.moveCalendarEvent(runtime.calendar, runtime.refreshToken, original.googleEventId!, before, target);
    stage = "commit";
    const saved = await db.transaction(async tx => {
      await lockSchedule(tx);
      const [released] = await tx.update(table).set({ status: "cancelled", lastError: "move_completed", provisioningToken: null })
        .where(owned).returning({ id: table.id });
      if (!released) return false;
      const revision = original.revision + 1;
      const management = "token" in actor ? { token: actor.token, hash: hashBookingManagementToken(actor.token) } : createBookingManagementToken();
      const [updated] = await tx.update(table).set({
        revision, startsAt: move.startsAt, endsAt: move.endsAt, occupiedUntil: move.occupiedUntil,
        expiresAt: move.endsAt, managementTokenExpiresAt: move.endsAt, managementTokenHash: management.hash,
      }).where(and(eq(table.id, id), eq(table.status, "confirmed"), eq(table.revision, original.revision))).returning({ id: table.id });
      if (!updated) throw new Error("Booking changed during move");
      await suppressBookingEmails(tx, id, "booking_rescheduled");
      await enqueueBookingEmails(tx, {
        ...target, email: original.email, joinUrl: before.joinUrl, timeZone: original.timeZone,
        managementUrl: runtime.email.origin + "/booking/manage#token=" + management.token,
        change: { revision, previousStart: original.startsAt, previousEnd: original.endsAt },
      }, runtime.email);
      return true;
    });
    if (!saved) return pending;
  } catch (error) {
    // A retry may follow a successful but unobserved write. Only the first
    // attempt can release a target on an explicit rejection from Zoom.
    if (move.status === "held" && stage === "zoom" && error instanceof ZoomMoveError &&
        error.phase === "read" && error.reason === "missing_read_scope") {
      const [released] = await db.update(table).set({ status: "cancelled", provisioningToken: null, lastError: "move_zoom_read_missing_read_scope" })
        .where(owned).returning({ id: table.id });
      if (!released) return pending;
      console.error("Zoom rescheduling requires meeting:read:meeting:admin (4711).");
      return { status: "configuration" } as const;
    }
    if (move.status === "held" && stage === "zoom" && error instanceof ZoomMoveRejected) {
      const [released] = await db.update(table).set({ status: "cancelled", lastError: "move_zoom_rejected" })
        .where(owned).returning({ id: table.id });
      return released ? { status: "unavailable" } as const : pending;
    }
    // Persist only controlled diagnostics. Provider responses may contain private links.
    const lastError = error instanceof ZoomMoveError
      ? `move_zoom_${error.phase}_${error.reason}`
      : "move_" + stage + "_unverified";
    await db.update(table).set({ status: "needs_review", lastError }).where(owned);
    return pending;
  }
  deps.scheduleBookingEmails(id);
  return completed;
}
