import { BadRequestException } from '@nestjs/common';

/** A bill's calendar date is independent of when it is entered or paid. */
export function resolveInvoiceDate(value?: string, now = new Date()): Date {
  if (value == null) return now;

  const message = 'Please choose a valid bill date in YYYY-MM-DD format.';
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException(message);
  }

  const date = new Date(`${value}T00:00:00.000Z`);
  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new BadRequestException(message);
  }

  // Use the business day in India even when the API server runs in UTC.
  const today = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (value > today) {
    throw new BadRequestException('Bill date cannot be in the future.');
  }

  return date;
}
