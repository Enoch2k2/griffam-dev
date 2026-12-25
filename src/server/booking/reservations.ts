import "server-only";
import { hashBookingManagementToken, isValidBookingManagementToken } from "./management-token";
import { createHash } from "node:crypto";
import { and, count, eq, gte, lt, ne, or, sql } from "drizzle-orm";
import { NOTICE_HOURS, candidateSlots, type Busy } from "@/features/booking/availability";
import { validateReservation } from "@/features/booking/reservation";
import type { Database } from "@/server/db/connection";
import { bookingReservation as table } from "@/server/db/schema";
import { readSettings } from "./settings";

export const HOLD_MINUTES = 10;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type FetchBusy = (start: string, end: string) => Promise<Busy[]>;

export async function lockSchedule(tx: Transaction) {
  await tx.execute(sql`set local lock_timeout = '3s'`);
  await tx.execute(sql`select pg_advisory_xact_lock(714103225)`);
  await tx.update(table).set({ status: "cancelled" }).where(and(eq(table.status, "held"), lt(table.expiresAt, sql`clock_timestamp()`)));
}

export async function checkSlot(tx: Transaction, proposed: string, fetchBusy: FetchBusy, excludeId?: string) {
  const settings = await readSettings(tx);
  const [{ now: before }] = await tx.select({ now: sql<string>`clock_timestamp()::text` }).from(sql`(select 1) as clock`);
  if (!settings.version || !candidateSlots(settings, new Date(before).toISOString(), 30, []).some(slot => slot.start === proposed)) return null;
  const start = new Date(proposed);
  const end = new Date(start.getTime() + 30 * 60_000);
  // Include external event buffers both before and after this candidate.
  const busy = await fetchBusy(new Date(start.getTime() - 30 * 60_000).toISOString(), new Date(end.getTime() + 30 * 60_000).toISOString());
  const local = await tx.select({ start: table.startsAt, end: table.endsAt }).from(table)
    .where(and(excludeId ? ne(table.id, excludeId) : undefined, ne(table.status, "cancelled"), lt(table.startsAt, new Date(end.getTime() + 30 * 60_000)), gte(table.occupiedUntil, start)));
  // Recheck elapsed notice after the network request, using the database clock.
  const [{ now }] = await tx.select({ now: sql<string>`clock_timestamp()::text` }).from(sql`(select 1) as clock`);
  const checkedAt = new Date(now);
  if (!candidateSlots(settings, checkedAt.toISOString(), 30, [...busy, ...local.map(row => ({ start: row.start.toISOString(), end: row.end.toISOString() }))]).some(slot => slot.start === proposed)) return null;
  const expiresAt = new Date(checkedAt.getTime() + HOLD_MINUTES * 60_000);
  return { start, end, expiresAt, checkedAt };
}

export async function holdReservation(db: Database, value: unknown, fetchBusy: FetchBusy) {
  const data = validateReservation(value);
  if (!data) return { status: "invalid" } as const;
  const requestHash = createHash("sha256").update(JSON.stringify([data.start, data.name, data.email, data.timeZone, data.notes])).digest("hex");
  return db.transaction(async tx => {
    await lockSchedule(tx);
    const [existing] = await tx.select().from(table).where(eq(table.id, data.id));
    if (existing) {
      if (existing.replacementFor || existing.requestHash !== requestHash) return { status: "id_conflict" } as const;
      if (existing.status === "cancelled") return { status: "expired" } as const;
      return { status: "existing", id: existing.id, state: existing.status, expiresAt: existing.expiresAt.toISOString() } as const;
    }
    const recent = gte(table.createdAt, sql`clock_timestamp() - interval '1 hour'`);
    const [total] = await tx.select({ value: count() }).from(table).where(recent);
    const [sender] = await tx.select({ value: count() }).from(table).where(and(recent, eq(table.email, data.email)));
    if (total.value >= 60 || sender.value >= 3) return { status: "limited" } as const;
    const slot = await checkSlot(tx, data.start, fetchBusy);
    if (!slot) return { status: "unavailable" } as const;
    const { start, end, expiresAt } = slot;
    await tx.insert(table).values({ id: data.id, requestHash, name: data.name, email: data.email, timeZone: data.timeZone, notes: data.notes, startsAt: start, endsAt: end, occupiedUntil: new Date(end.getTime() + 30 * 60_000), expiresAt });
    return { status: "held", id: data.id, expiresAt: expiresAt.toISOString() } as const;
  });
}

// Held slots expire; provisioning/ambiguous outcomes must keep blocking until reconciled.
export async function reservationBusy(db: Database, start: Date, end: Date): Promise<Busy[]> {
  const rows = await db.select({ start: table.startsAt, end: table.endsAt }).from(table).where(and(
    ne(table.status, "cancelled"), or(ne(table.status, "held"), gte(table.expiresAt, sql`clock_timestamp()`)),
    lt(table.startsAt, end), gte(table.occupiedUntil, start),
  ));
  return rows.map(row => ({ start: row.start.toISOString(), end: row.end.toISOString() }));
}

// Only server callers supply owner authority. Client requests must use the
// management capability, never a booking ID from the request body.
export type MoveActor = { ownerBookingId: string } | { token: string };
export type MoveRequest = { requestId: string; revision: number; start: string };

export async function holdReplacement(db: Database, actor: MoveActor, move: MoveRequest, fetchBusy: FetchBusy) {
  const { requestId, revision, start } = move;
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId)
    || !Number.isSafeInteger(revision) || revision < 0 || typeof start !== "string") return { status: "invalid" } as const;
  if ("token" in actor && !isValidBookingManagementToken(actor.token)) return { status: "invalid" } as const;

  return db.transaction(async tx => {
    await lockSchedule(tx);
    const identity = "token" in actor
      ? and(eq(table.managementTokenHash, hashBookingManagementToken(actor.token)), gte(table.managementTokenExpiresAt, sql`clock_timestamp()`))
      : eq(table.id, actor.ownerBookingId);
    const [original] = await tx.select().from(table).where(identity).for("update");
    if (!original || original.replacementFor) return { status: "invalid" } as const;
    const id = "move-" + requestId;
    const requestHash = createHash("sha256").update(JSON.stringify([original.id, revision, start])).digest("hex");
    const [existing] = await tx.select().from(table).where(eq(table.id, id));
    if (existing) {
      if (existing.requestHash !== requestHash) return { status: "conflict" } as const;
      return { status: "existing", id, state: existing.status, expiresAt: existing.expiresAt.toISOString() } as const;
    }
    if (original.status !== "confirmed" || original.revision !== revision) return { status: "conflict" } as const;
    const [active] = await tx.select({ id: table.id }).from(table)
      .where(and(eq(table.replacementFor, original.id), ne(table.status, "cancelled")));
    if (active) return { status: "conflict" } as const;
    const notice = "token" in actor ? NOTICE_HOURS * 3600000 : 0;
    const eligible = (now: number) => original.startsAt.getTime() > now && original.startsAt.getTime() - now >= notice;
    if (!eligible(Date.now())) return { status: "cutoff" } as const;
    const slot = await checkSlot(tx, start, fetchBusy);
    if (!slot) return { status: "unavailable" } as const;
    if (!eligible(slot.checkedAt.getTime())) return { status: "cutoff" } as const;
    await tx.insert(table).values({
      id, requestHash, replacementFor: original.id, revision,
      name: original.name, email: original.email, timeZone: original.timeZone, notes: "",
      startsAt: slot.start, endsAt: slot.end, occupiedUntil: new Date(slot.end.getTime() + 30 * 60_000),
      expiresAt: slot.expiresAt,
    });
    return { status: "held", id, expiresAt: slot.expiresAt.toISOString() } as const;
  });
}
