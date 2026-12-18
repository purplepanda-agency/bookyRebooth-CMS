/** Minimum free time between a new booking and an existing busy block. */
export const BOOKING_GAP_MINUTES = 30;

/** Bookings are always treated as at least this long for conflict checks. */
export const DEFAULT_APPOINTMENT_MINUTES = 60;

export const BOOKING_GAP_MS = BOOKING_GAP_MINUTES * 60_000;
export const DEFAULT_APPOINTMENT_MS = DEFAULT_APPOINTMENT_MINUTES * 60_000;

/**
 * How far before the first slot we must query the calendar so a busy block
 * just outside the window still applies (appointment length + gap).
 */
export const BUSY_QUERY_LOOKBACK_MINUTES =
  DEFAULT_APPOINTMENT_MINUTES + BOOKING_GAP_MINUTES;

export const BUSY_QUERY_LOOKAHEAD_MINUTES = BOOKING_GAP_MINUTES;

/**
 * True when a candidate booking is too close to an existing busy block.
 *
 * Example — busy 14:00–15:00, booking lasts 60 min, gap 30 min:
 * - 12:30–13:30 OK (30 min free before the block)
 * - 13:00–14:00 blocked (no gap before the block)
 * - 15:00–16:00 blocked
 * - 15:30–16:30 OK (30 min free after the block)
 */
export function bookingConflictsWithBusy(input: {
  slotStartMs: number;
  slotEndMs: number;
  busyStartMs: number;
  busyEndMs: number;
  gapMinutes?: number;
  minAppointmentMinutes?: number;
}): boolean {
  if (
    !Number.isFinite(input.slotStartMs) ||
    !Number.isFinite(input.slotEndMs) ||
    !Number.isFinite(input.busyStartMs) ||
    !Number.isFinite(input.busyEndMs)
  ) {
    return false;
  }

  const gapMs = (input.gapMinutes ?? BOOKING_GAP_MINUTES) * 60_000;
  const minAppointmentMs =
    (input.minAppointmentMinutes ?? DEFAULT_APPOINTMENT_MINUTES) * 60_000;
  const slotDurationMs = Math.max(
    0,
    input.slotEndMs - input.slotStartMs,
  );
  const bookingEndMs =
    input.slotStartMs + Math.max(slotDurationMs, minAppointmentMs);

  // Require `gap` free time between the booking and the busy block.
  const entirelyBefore = bookingEndMs + gapMs <= input.busyStartMs;
  const entirelyAfter = input.busyEndMs + gapMs <= input.slotStartMs;
  return !(entirelyBefore || entirelyAfter);
}

/** @deprecated Use BOOKING_GAP_MINUTES — kept for call-site compatibility. */
export const BOOKING_BUFFER_MINUTES = BOOKING_GAP_MINUTES;
/** @deprecated Use BOOKING_GAP_MS */
export const BOOKING_BUFFER_MS = BOOKING_GAP_MS;
