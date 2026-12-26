// India-day helpers. The server may run in UTC, but the business day is IST.
const TZ = 'Asia/Kolkata';

/** Today in India as "YYYY-MM-DD". */
export const todayIST = (now = new Date()): string =>
  now.toLocaleDateString('en-CA', { timeZone: TZ });

/** Current India time as "HH:mm" (24h), comparable with slotFrom/slotTo. */
export const nowTimeIST = (now = new Date()): string =>
  now.toLocaleTimeString('en-GB', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

/** "YYYY-MM-DD" -> Date at UTC midnight (what a @db.Date column stores). */
export const dayToDate = (day: string): Date =>
  new Date(`${day}T00:00:00.000Z`);

/** Last moment of that day in India: something due that day is late only after it. */
export const endOfDayIST = (day: string): Date =>
  new Date(`${day}T23:59:59.999+05:30`);

/** @db.Date value -> "YYYY-MM-DD". */
export const dateToDay = (d: Date): string => d.toISOString().slice(0, 10);

/** "09:00","11:00" -> "9–11 AM"; same text the frontend shows. */
export function slotText(
  from: string | null,
  to: string | null,
): string | null {
  if (!from || !to) return null;
  const part = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return {
      text: m === 0 ? String(h12) : `${h12}:${String(m).padStart(2, '0')}`,
      ap: h < 12 ? 'AM' : 'PM',
    };
  };
  const a = part(from);
  const b = part(to);
  return a.ap === b.ap
    ? `${a.text}–${b.text} ${b.ap}`
    : `${a.text} ${a.ap}–${b.text} ${b.ap}`;
}

/** "Today", "Tomorrow" or "27 Dec". */
export function shortDay(day: string, now = new Date()): string {
  if (day === todayIST(now)) return 'Today';
  if (day === todayIST(new Date(now.getTime() + 24 * 60 * 60 * 1000)))
    return 'Tomorrow';
  return dayToDate(day).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}
