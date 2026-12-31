import { dayToDate } from '../delivery-orders/delivery-time';

// How dates and money read in messages and on payslips.

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** "2026-12-05" -> "5 Dec" */
export const shortDate = (day: string) =>
  `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;

/** "2026-12-05" -> "5 Dec 2026" */
export const fullDate = (day: string) => `${shortDate(day)} ${day.slice(0, 4)}`;

/** "2026-12" -> "December 2026" */
export const monthLabel = (month: string) =>
  dayToDate(`${month}-01`).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

export const rupees = (amount: number) => `₹${amount.toLocaleString('en-IN')}`;

/** "123456789012" -> "•••• 9012" */
export const masked = (value: string | null) =>
  value && `•••• ${value.slice(-4)}`;
