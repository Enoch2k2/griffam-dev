"use client";

import { useRouter } from "next/navigation";
import { BookingAdminCancel } from "./booking-admin-cancel";
import { Reschedule, type PendingMove } from "./reschedule";
import { BOOKING_TIME_ZONE } from "./time-zone";

export function AdminReschedule({ id, start, end, revision, pendingMove }: {
  id: string; start: string; end: string; revision: number; pendingMove?: PendingMove;
}) {
  const router = useRouter();
  return <Reschedule actor={{ id }} current={{ start, end }} revision={revision} zone={BOOKING_TIME_ZONE}
    pendingMove={pendingMove} onSuccess={() => router.refresh()}>
    <BookingAdminCancel id={id} />
  </Reschedule>;
}
