import "server-only";
import { getAdminAccess } from "@/server/auth/access";
import { getDatabase } from "@/server/db";
import { isValidBookingManagementToken } from "./management-token";
import { readBookingRuntime } from "./readiness";
import { takeBookingRequest } from "./request-budget";
import { rescheduleBooking } from "./reschedule";

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

export const ownerReschedule = (request: Request) => handle(request, true);
export const clientReschedule = (request: Request) => handle(request, false);

async function handle(request: Request, owner: boolean) {
  try {
    if (!process.env.BETTER_AUTH_URL || request.headers.get("origin") !== new URL(process.env.BETTER_AUTH_URL).origin)
      return reply({ error: "Invalid request origin." }, 403);
    if (owner) {
      const access = await getAdminAccess(request.headers);
      if (access.status !== "authorized") return reply({ error: "Owner access is required." }, access.status === "unavailable" ? 503 : 403);
    }
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply({ error: "Expected JSON." }, 415);
    if (Number(request.headers.get("content-length")) > 1024) return reply({ error: "Request too large." }, 413);
    const input = await request.json().catch(() => null);
    const invalid = () => reply({ error: "Check your booking link and selected time." }, 400);
    if (!input || typeof input !== "object" || Object.keys(input).length !== 4) return invalid();
    const { id, token, requestId, revision, start } = input;
    if (typeof requestId !== "string" || requestId.length !== 36 || !Number.isSafeInteger(revision) || revision < 0 ||
        typeof start !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/.test(start)) return invalid();
    if (owner ? typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id) : !isValidBookingManagementToken(token)) return invalid();

    const db = getDatabase();
    if (!owner && !await takeBookingRequest(db)) return reply({ error: "Please try again in a minute." }, 429);
    const runtime = await readBookingRuntime(db);
    if (!runtime) return reply({ error: "Rescheduling is temporarily unavailable." }, 503);
    const result = await rescheduleBooking(db, owner ? { ownerBookingId: id } : { token }, { requestId, revision, start }, runtime);
    switch (result.status) {
      case "rescheduled": return reply({ status: result.status });
      case "configuration": return reply({ status: result.status, error: owner
        ? "Enable meeting:read:meeting:admin in Zoom. The original booking is unchanged."
        : "Rescheduling is temporarily unavailable. Your original booking is unchanged. Please contact GriffamDev." }, 503);
      case "pending": return reply({ status: result.status }, 202);
      case "cutoff": return reply({ error: owner ? "This call can no longer be moved." : "Please contact GriffamDev to make changes within 24 hours." }, 409);
      case "unavailable": return reply({ error: "That time is unavailable. Choose another time.", status: result.status }, 409);
      case "conflict": return reply({ error: owner ? "Refresh the booking list to check the current time." : "Reopen your latest booking email to check the current time." }, 409);
      default: return reply({ error: "This booking link is invalid or expired." }, 404);
    }
  } catch {
    return reply({ error: "We couldn’t verify the change. Check again using the same request." }, 503);
  }
}
