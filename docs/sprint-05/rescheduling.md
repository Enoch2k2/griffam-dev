# Move a discovery call

The internal reservation step is implemented in `holdReplacement`. Migration
0012 links a temporary replacement to the confirmed reservation and permits
one active replacement per booking. A hold expires after ten minutes, leaving
the original appointment intact. The booking list hides these internal rows.
No public route starts a move yet.

The server entry point is `rescheduleBooking`. Supply the original actor and
unchanged request to retry. An authenticated owner can recover a move using
the original booking ID, the replacement ID without its `move-` prefix,
the stored revision and the proposed start in canonical UTC. Recovery checks
provider state first. A provisioning claim can be reclaimed after five minutes.
A `needs_review` row records the last unverified step in `last_error`.
Both times stay blocked until completion. Never release a move using ordinary
booking recovery. Only a completed operation carries `move_completed`.

Before exposing controls, verify the Zoom update permission in
[provider setup](../booking-providers.md). Add owner visibility for pending
operations and a retry action. Automatic rollback is not implemented.

## Client and owner journey

Open **Reschedule** from the secure management link or an authenticated owner
booking card. Show the current appointment while browsing the existing calendar.
Compare the original and proposed dates in Central Time with CST/CDT labels.
Show the selected local time as well if the visitor chose another zone.
Only **Confirm new time** submits a change. **Keep current time** leaves the
booking and its reminders intact.

Proposed policy for review: clients need at least 24 hours before the original
call. Owners may move an upcoming call inside that cutoff. Both choose a new
slot with 24 hours’ notice, within the existing 30-day horizon, with the same
30-minute duration and 30-minute buffer. Pending changes can be checked again
even after the cutoff. No new client account is required.

## Implementation order

1. **Reserve the replacement.** Use the existing client token or owner session
   and exact origin checks. Accept a request ID, expected booking revision and
   proposed start. Derive the end, buffer, contacts and provider IDs server-side.
   Under the existing schedule lock, check the current revision, status, notice,
   saved hours and fresh Google busy intervals. Hold a separate replacement row
   under the existing no-overlap constraint. Initially offer only slots already
   available with the original call in place. Link the hold to a durable change
   record with one active change per booking. Block concurrent cancellation and
   edits. Replays return the same operation. Reject changed inputs for the same ID.
2. **Move the existing meeting and invitation.** Before external writes, commit
   a non-expiring pending state for the hold. Recheck availability excluding
   that hold. Verify Zoom host and agenda marker and Google's private booking
   marker. Move Zoom first, verify its time and join URL, then update the same
   Calendar event with attendee updates enabled. Read back both records. Never
   create another meeting or invitation on timeout. If no provider changed,
   release the hold on a definitive failure. If either result is uncertain,
   retain both slots and show the owner which provider needs verification.
   Recovery reads current state and completes missing steps or verifies a
   rollback before releasing either slot.
3. **Commit and notify.** Within one transaction, verify operation ownership,
   release the replacement hold and move the original reservation to the new
   range. Advance its revision and update management expiry. For owner changes
   generate a fresh client link because only the original digest is stored.
   Suppress stale confirmations and reminders. Include the revision in new
   email job IDs and recheck it before delivery, including reclaimed jobs.
   Queue a change notice with both dates and one replacement reminder due
   24 hours before the call. Redact delivered link tokens. A message already
   accepted by the provider cannot be recalled.
4. **Expose controls and verify.** Add client and admin controls only after
   recovery works. Check keyboard navigation, both themes, narrow screens,
   expired links, DST, cutoff equality and stale tabs. In disposable PostgreSQL
   race two moves, a move against a new reservation, and a move against
   cancellation. Simulate lost responses after each provider write and after
   database commit. Verify retries produce one active slot, one meeting, one
   invitation and one current reminder. Before launch use a controlled booking
   to verify the original slot reopens, the new slot stays blocked, the client
   receives the update and cancellation still works at the new time.
