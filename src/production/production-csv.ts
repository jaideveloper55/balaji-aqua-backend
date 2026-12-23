/** Quotes a cell when needed, and stops Excel running typed text as a formula. */
const cell = (value: string | number | null): string => {
  if (value === null) return '';
  if (typeof value === 'number') return String(value);
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Starts with a BOM so Excel reads it as UTF-8. */
export const toCsv = (
  headers: string[],
  rows: (string | number | null)[][],
): Buffer =>
  Buffer.from(
    '\ufeff' + [headers, ...rows].map((r) => r.map(cell).join(',')).join('\n'),
    'utf-8',
  );
