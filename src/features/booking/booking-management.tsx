"use client";

import { useEffect, useRef, useState } from "react";
import { Reschedule, type PendingMove } from "./reschedule";
import Link from "next/link";
import { BOOKING_TIME_ZONE, formatBookingDate, formatBookingTime } from "./time-zone";

type ManagedBooking = { revision: number; pendingMove?: PendingMove; start: string; end: string; timeZone: string; status: string; cancellable: boolean };
export function BookingManagement() {
  const token = useRef("");
  const [capability, setCapability] = useState("");
  const [changed, setChanged] = useState(false);
  const [booking, setBooking] = useState<ManagedBooking | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    // Email links keep the capability in a URL fragment so it is not sent to
    // server logs or referrers. Also accept query tokens from confirmation emails
    // sent before this format was deployed. Remove either form from history first.
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const capability = fragment.get("token") ?? new URLSearchParams(window.location.search).get("token") ?? token.current;
    window.history.replaceState(null, "", "/booking/manage");
    token.current = capability;
    let active = true;
    fetch("/api/booking/manage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: capability, action: "read" }), cache: "no-store",
    })
      .then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Booking details are unavailable.");
        return data.booking as ManagedBooking;
      })
      .then(data => { if (active) { setBooking(data); setCapability(capability); } })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "Booking details are unavailable."); });
    return () => { active = false; };
  }, []);

  async function cancel() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/booking/manage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token.current, action: "cancel" }), cache: "no-store",
      });
      const data = await response.json();
      if (!response.ok && response.status !== 202) throw new Error(data.error || "Cancellation could not be completed.");
      if (response.status === 202) throw new Error(data.error);
      setDone(true);
      setBooking(current => current ? { ...current, status: "cancelled", cancellable: false } : current);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Cancellation could not be completed.");
    } finally { setBusy(false); }
  }

  const date = booking ? formatBookingDate(booking.start) : "";

  return <section className="page-section booking-management">
    <p className="eyebrow">Your booking</p>
    <h1>Manage your discovery call.</h1>
    {booking ? <>
      <div className="booking-management-card">
        {changed && booking.status === "confirmed" && <p role="status">Call rescheduled. Check your email for the updated invitation.</p>}
        <p><strong>{date}</strong></p>
        <p>{formatBookingTime(booking.start)} – {formatBookingTime(booking.end)}</p>
        <p>Free 30-minute GriffamDev call · Central Time ({BOOKING_TIME_ZONE}){booking.timeZone !== BOOKING_TIME_ZONE && <><br />Your selected display time zone: {booking.timeZone.replaceAll("_", " ")}</>}</p>
        {booking.status === "cancelled" || done ? <p role="status">This call has been cancelled. A confirmation email is on its way.</p>
          : booking.status === "cancellation_pending" ? <>
            <p role="status">Your cancellation needs another check to finish.</p>
            <button className="button secondary" type="button" disabled={busy} onClick={() => void cancel()}>{busy ? "Checking cancellation…" : "Retry cancellation"}</button>
          </>
          : booking.cancellable || booking.pendingMove ? <>
            {!booking.pendingMove && <p>You can reschedule or cancel until 24 hours before your call.</p>}
            {confirming ? <>
              <p>Confirm cancellation of this call, Zoom meeting, and Calendar invitation?</p>
              <button className="button secondary" type="button" disabled={busy} onClick={() => void cancel()}>{busy ? "Cancelling…" : "Confirm cancellation"}</button>
              <button className="button secondary" type="button" disabled={busy} onClick={() => setConfirming(false)}>Keep my call</button>
            </> : <Reschedule key={booking.revision} actor={{ token: capability }} current={booking} zone={booking.timeZone}
              revision={booking.revision} pendingMove={booking.pendingMove} onSuccess={slot => {
                setChanged(true);
                setBooking({ ...booking, ...slot, pendingMove: undefined, revision: booking.revision + 1,
                  cancellable: Date.parse(slot.start) - Date.now() >= 86400000 });
              }}>
              <button className="button secondary" type="button" disabled={busy} onClick={() => setConfirming(true)}>Cancel this call</button>
            </Reschedule>}
          </> : <p>Online cancellation is available until 24 hours before your call. <Link href="/contact">Contact GriffamDev</Link> if you need help.</p>}
      </div>
    </> : error ? <p role="alert">{error}</p> : <p role="status">Loading your booking…</p>}
    {error && booking && <p role="alert">{error}</p>}
    <div className="actions"><Link className="button secondary" href="/book">Book another call</Link></div>
  </section>;
}
