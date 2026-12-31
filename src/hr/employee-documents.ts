import { Employee } from '@prisma/client';
import { addDays } from '../dashboard/sales-trend-buckets';
import { dateToDay } from '../delivery-orders/delivery-time';
import { fullDate } from './hr-text';
import { LICENCE_WARNING_DAYS } from './hr.constants';

/** Same shape as the frontend's `EmployeeDocument`. */
export interface EmployeeDocument {
  key: 'aadhaar' | 'pan' | 'police' | 'licence';
  label: string;
  state: 'ok' | 'missing' | 'expiring' | 'expired';
  text: string; // "Added", "Expired 12 Oct 2026"
}

type Papers = Pick<
  Employee,
  'job' | 'aadhaar' | 'pan' | 'licence' | 'licenceExpiry' | 'policeVerified'
>;

/** Papers this worker needs. Only drivers need a licence. */
export function documentsOf(e: Papers, today: string): EmployeeDocument[] {
  const paper = (
    key: EmployeeDocument['key'],
    label: string,
    has: unknown,
    done = 'Added',
  ): EmployeeDocument => ({
    key,
    label,
    state: has ? 'ok' : 'missing',
    text: has ? done : 'Missing',
  });
  const documents = [
    paper('aadhaar', 'Aadhaar', e.aadhaar),
    paper('pan', 'PAN', e.pan),
    paper('police', 'Police check', e.policeVerified, 'Done'),
  ];
  if (e.job !== 'driver') return documents;

  const licence = paper('licence', 'Driving licence', e.licence);
  if (e.licence && e.licenceExpiry) {
    const ends = dateToDay(e.licenceExpiry);
    if (ends < today) licence.state = 'expired';
    else if (ends <= addDays(today, LICENCE_WARNING_DAYS))
      licence.state = 'expiring';
    licence.text = `${ends < today ? 'Expired' : 'Valid till'} ${fullDate(ends)}`;
  }
  return [...documents, licence];
}

/** One short line about the most serious problem, or null. */
export function documentProblem(documents: EmployeeDocument[]) {
  const has = (state: EmployeeDocument['state']) =>
    documents.filter((d) => d.state === state);
  if (has('expired').length) return 'Licence expired';
  if (has('expiring').length) return 'Licence ends soon';
  const missing = has('missing');
  if (missing.length === 0) return null;
  return missing.length === 1
    ? `${missing[0].label} missing`
    : `${missing.length} documents missing`;
}
