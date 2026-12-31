// Staff rules. Keep in step with the frontend's Employees, Attendance and Salary constants.

export type Department = 'plant' | 'delivery' | 'admin';

/** Positions, and the department each one belongs to. */
export const JOBS: Record<string, { label: string; department: Department }> = {
  driver: { label: 'Driver', department: 'delivery' },
  manager: { label: 'Manager', department: 'admin' },
  accountant: { label: 'Accountant', department: 'admin' },
  helper: { label: 'Helper', department: 'delivery' },
  operator: { label: 'Operator', department: 'plant' },
};
export const JOB_KEYS = Object.keys(JOBS);

/** Ask for a new licence this many days before the old one runs out. */
export const LICENCE_WARNING_DAYS = 45;

/** The company runs one shift. Later than start + grace counts as late. */
export const SHIFT = {
  start: '09:00',
  halfDayEnd: '13:00',
  graceMinutes: 15,
};

export const WEEK_OFF_DAY = 0; // Sunday

/** Days the plant is closed. Add every new year here: leave and pay are counted from it. */
export const HOLIDAYS: Record<string, string> = {
  '2026-10-02': 'Gandhi Jayanti',
  '2026-11-08': 'Diwali',
  '2026-12-25': 'Christmas',
  '2027-01-01': 'New Year',
  '2027-01-15': 'Pongal',
  '2027-01-26': 'Republic Day',
};

/** Overtime pays this many times the hourly rate. The date decides which one. */
export const OVERTIME_TIMES = { regular: 1.5, weekoff: 2, holiday: 2.5 };

/** Worker's share of provident fund, on the basic pay earned. */
export const PF_RATE = 0.12;
