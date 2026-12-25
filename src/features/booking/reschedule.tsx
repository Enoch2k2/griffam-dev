"use client";

import { useRef, useState, type ReactNode } from "react";
import { BookingCalendar } from "./booking-calendar";
import { dateKeyForInstant, groupSlotsByDate, monthKey, type BookingSlot, type SlotsByDate } from "./calendar-view";
import { BOOKING_TIME_ZONE, formatBookingRange } from "./time-zone";
import styles from "./reschedule.module.css";

export type PendingMove = BookingSlot & { requestId: string; revision: number; stage?: string };
type Props = {
  actor: { id: string } | { token: string };
  current: BookingSlot;
  revision: number;
  zone: string;
  pendingMove?: PendingMove;
  onSuccess: (slot: BookingSlot) => void;
  children?: ReactNode;
};

function Time({ title, slot, zone }: { title: string; slot: BookingSlot; zone: string }) {
  const local = new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "short" });
  return <div><strong>{title}</strong><p>{formatBookingRange(slot.start, slot.end)}</p>
    {zone !== BOOKING_TIME_ZONE && <small>{local.formatRange(new Date(slot.start), new Date(slot.end))} · {zone.replaceAll("_", " ")}</small>}
  </div>;
}

export function Reschedule({ actor, current, revision, zone, pendingMove, onSuccess, children }: Props) {
  const [step, setStep] = useState<"idle" | "choose" | "review" | "pending" | "done">(pendingMove ? "pending" : "idle");
  const [move, setMove] = useState(pendingMove);
  const [slots, setSlots] = useState<SlotsByDate>({});
  const [date, setDate] = useState("");
  const [month, setMonth] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const owner = "id" in actor;
  async function browse() {
    setStep("choose"); setMessage(""); setBusy(true); setMonth("");
    try {
      const response = await fetch("/api/booking/availability", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !data.bookingEnabled || !Array.isArray(data.slots)) throw new Error();
      const grouped = groupSlotsByDate(data.slots, zone);
      const first = Object.keys(grouped).sort()[0];
      if (!first) { setMessage("No other times are available in the next 30 days."); return; }
      setSlots(grouped); setDate(first); setMonth(monthKey(first));
    } catch { setMessage("We couldn’t load the calendar. Please try again."); }
    finally { setBusy(false); }
  }
  async function submit() {
    if (!move || lock.current) return;
    lock.current = true;
    setBusy(true); setMessage("");
    try {
      const response = await fetch(owner ? "/api/admin/bookings/reschedule" : "/api/booking/reschedule", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ ...actor, requestId: move.requestId, revision: move.revision, start: move.start }),
      });
      const data = await response.json();
      if (response.status === 200 && data.status === "rescheduled") {
        setStep("done"); onSuccess({ start: move.start, end: move.end }); return;
      }
      if (data.status === "configuration") {
        setMove(undefined); setStep("idle"); setMessage(data.error); return;
      }
      if (data.status === "unavailable") { await browse(); setMessage(data.error); return; }
      setStep("pending");
      setMessage(data.error || "The move is still being verified. Check again shortly.");
    } catch {
      setStep("pending"); setMessage("We lost the connection. Check the change before making another request.");
    } finally { lock.current = false; setBusy(false); }
  }
  if (step === "done") return <p role="status">Call rescheduled. The updated invitation and confirmation email are on their way.</p>;
  if (step === "idle") return <div className={styles.controls}>
    <button type="button" className="button" onClick={browse}>Reschedule</button>{children}
    {message && <p role="alert">{message}</p>}
  </div>;
  const pending = step === "pending";
  return <section className={styles.panel} aria-label="Reschedule discovery call">
    {step === "choose" ? <>
      <p className="eyebrow">Choose a new time</p>
      <p>Your current time stays booked until you confirm a change.</p>
      {busy ? <p role="status">Checking availability…</p> : month ?
        <BookingCalendar slotsByDate={slots} selectedDate={date} visibleMonth={month} timeZone={zone}
          bookingEnabled slotAction="Review" today={dateKeyForInstant(new Date().toISOString(), zone)}
          onSelectDate={setDate} onMonthChange={setMonth} onSelectSlot={slot => {
            setMove({ ...slot, requestId: crypto.randomUUID(), revision }); setStep("review"); setMessage("");
          }} /> : <button type="button" className="button secondary" onClick={browse}>Refresh times</button>}
    </> : move && <>
      <p className="eyebrow" role="status">{pending ? "Time change pending" : "Review time change"}</p>
      <div className={styles.compare}>
        <Time title="Original time" slot={current} zone={zone} />
        <Time title="Proposed time" slot={move} zone={zone} />
      </div>
      <p>{pending ? (move.stage ? move.stage + " pending. " : "") + "Check the change before relying on either time." :
        "The Zoom link stays the same. We’ll update the calendar invitation and email both parties."}</p>
      <div className={styles.controls}>
        <button type="button" disabled={busy} className="button" onClick={submit}>{busy ? "Checking…" : pending ? "Check time change" : "Confirm new time"}</button>
        {!pending && <button type="button" disabled={busy} className="button secondary" onClick={browse}>Choose another time</button>}
      </div>
    </>}
    {message && <p role="alert">{message}</p>}
    {!pending && <button type="button" className="button secondary" disabled={busy} onClick={() => { setMessage(""); setStep("idle"); }}>Keep current time</button>}
  </section>;
}
