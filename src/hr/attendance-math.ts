import { AttendanceMark, AttendanceStatus } from '@prisma/client';
import { addDays } from '../dashboard/sales-trend-buckets';
import { dateToDay, dayToDate } from '../delivery-orders/delivery-time';
import { HOLIDAYS, SHIFT, WEEK_OFF_DAY } from './hr.constants';

// Pure rules, no database. Days are "YYYY-MM-DD" and months "YYYY-MM", so they compare as text.

export type Mark = Pick<
  AttendanceMark,
  'status' | 'checkIn' | 'checkOut' | 'note'
>;
/** One worker's marks, by day. */
export type DayMarks = Map<string, Mark>;

export const marksByDay = (marks: AttendanceMark[]): DayMarks =>
  new Map(marks.map((mark) => [dateToDay(mark.date), mark]));

export interface Employment {
  joinedOn: string;
  leftOn: string | null;
}

/** Weekly off and holidays need no marking, but someone may still work. */
export const closedDay = (day: string): 'holiday' | 'weekoff' | null => {
  if (HOLIDAYS[day]) return 'holiday';
  return dayToDate(day).getUTCDay() === WEEK_OFF_DAY ? 'weekoff' : null;
};

/** Every day from `from` to `to`, both included. */
export const daysIn = (from: string, to: string) => {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
};

/** The same, without weekly offs and holidays. */
export const workingDaysIn = (from: string, to: string) =>
  daysIn(from, to).filter((day) => !closedDay(day));

/** First and last day of a month. */
export const monthRange = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate(); // day 0 of the next month
  return { from: `${month}-01`, to: `${month}-${days}` };
};

/** On the staff that day: joined by then, and not gone yet. */
export const onStaff = ({ joinedOn, leftOn }: Employment, day: string) =>
  joinedOn <= day && (!leftOn || day <= leftOn);

const minutes = (time: string) => {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
};

/** Came for the full day, but after the grace time. */
const isLate = ({ status, checkIn }: Mark) =>
  status === AttendanceStatus.PRESENT &&
  !!checkIn &&
  minutes(checkIn) - minutes(SHIFT.start) > SHIFT.graceMinutes;

/** Totals up to today: leave planned for later is not a missed day yet. */
export function summariseMonth(
  worker: Employment,
  marks: DayMarks,
  month: string,
  today: string,
) {
  const { from, to } = monthRange(month);
  const count = { PRESENT: 0, HALF_DAY: 0, LEAVE: 0, ABSENT: 0 };
  let late = 0;
  let unmarked = 0;
  for (const day of daysIn(from, to)) {
    if (day > today || !onStaff(worker, day)) continue;
    const mark = marks.get(day);
    if (mark) count[mark.status]++;
    else if (!closedDay(day)) unmarked++;
    if (mark && isLate(mark)) late++;
  }
  const marked = count.PRESENT + count.HALF_DAY + count.LEAVE + count.ABSENT;
  const daysWorked = count.PRESENT + count.HALF_DAY / 2;
  return {
    present: count.PRESENT, // full days, late ones included
    halfDay: count.HALF_DAY,
    leave: count.LEAVE,
    absent: count.ABSENT,
    late,
    unmarked,
    daysWorked,
    percent: marked ? Math.round((daysWorked / marked) * 100) : null,
  };
}
