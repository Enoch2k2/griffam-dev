import "server-only";
import { and, gte, inArray, ne, or, sql } from "drizzle-orm";
import type { Database } from "@/server/db/connection";
import { bookingReservation as table } from "@/server/db/schema";

export async function pendingMoves(db: Database, ids: string[]) {
  if (!ids.length) return new Map<string, never>();
  const rows = await db.select({
    id: table.id, original: table.replacementFor, start: table.startsAt, end: table.endsAt,
    status: table.status, error: table.lastError, revision: table.revision,
  }).from(table).where(and(inArray(table.replacementFor, ids), ne(table.status, "cancelled"),
    or(ne(table.status, "held"), gte(table.expiresAt, sql`clock_timestamp()`))));
  return new Map(rows.map(row => [row.original!, {
    requestId: row.id.slice(5), revision: row.revision,
    start: row.start.toISOString().replace(".000Z", "Z"), end: row.end.toISOString(),
    stage: row.status === "held" ? "Availability check" : row.error === "move_zoom_unverified" ? "Zoom verification"
      : row.error?.startsWith("move_zoom_") ? "Zoom · " + row.error.slice(10).replaceAll("_", " ")
      : row.error === "move_calendar_unverified" ? "Google Calendar verification"
      : row.error === "move_commit_unverified" ? "Booking update" : "Provider verification",
  }]));
}
