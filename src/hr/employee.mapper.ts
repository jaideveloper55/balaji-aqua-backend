import { Employee, LeaveStatus, Prisma } from '@prisma/client';
import {
  dateToDay,
  dayToDate,
  todayIST,
} from '../delivery-orders/delivery-time';
import { documentProblem, documentsOf } from './employee-documents';
import { masked } from './hr-text';
import { JOBS } from './hr.constants';

/** Also loads the approved leave that covers today, if there is one. */
export const withLeaveToday = () => {
  const today = dayToDate(todayIST());
  return {
    leaves: {
      where: {
        status: LeaveStatus.APPROVED,
        fromDate: { lte: today },
        toDate: { gte: today },
      },
      select: { toDate: true },
      take: 1,
    },
  } satisfies Prisma.EmployeeInclude;
};
export type EmployeeRow = Prisma.EmployeeGetPayload<{
  include: ReturnType<typeof withLeaveToday>;
}>;

const day = (date: Date | null) => date && dateToDay(date);

/** When they work here, as days. */
export const employmentOf = (e: Pick<Employee, 'joinedOn' | 'leftOn'>) => ({
  joinedOn: dateToDay(e.joinedOn),
  leftOn: day(e.leftOn),
});

/** What any staff list shows about a worker. No pay and no ID numbers in here. */
export const toEmployeeCard = (e: Employee) => ({
  id: e.id,
  code: `EMP-${String(e.seq).padStart(3, '0')}`,
  name: e.name,
  designation: e.designation ?? JOBS[e.job]?.label ?? e.job,
  department: JOBS[e.job]?.department ?? 'admin',
  phone: e.phone,
  ...employmentOf(e),
});

/** DB row -> the frontend's `Employee`, with every number in full. */
export const toEmployeeView = (e: EmployeeRow) => {
  const documents = documentsOf(e, todayIST());
  return {
    ...toEmployeeCard(e),
    altPhone: e.altPhone,
    email: e.email,
    address: e.address,
    fatherName: e.fatherName,
    dob: day(e.dob),
    gender: e.gender?.toLowerCase() ?? null,
    bloodGroup: e.bloodGroup,
    emergencyName: e.emergencyName,
    emergencyRelation: e.emergencyRelation,
    emergencyPhone: e.emergencyPhone,
    job: e.job,
    workType: e.workType.toLowerCase(),
    vehicle: e.vehicle,
    payType: e.payType.toLowerCase(),
    payRate: Number(e.payRate),
    hra: Number(e.hra),
    conveyance: Number(e.conveyance),
    food: Number(e.food),
    pf: e.pf,
    bankAccount: e.bankAccount,
    ifsc: e.ifsc,
    upiId: e.upiId,
    aadhaar: e.aadhaar,
    pan: e.pan,
    licence: e.licence,
    licenceExpiry: day(e.licenceExpiry),
    policeVerified: e.policeVerified,
    leaveBalance: e.leaveBalance,
    leaveTill: day(e.leaves[0]?.toDate ?? null), // set while they are on leave today
    documents,
    documentProblem: documentProblem(documents),
  };
};

/** For lists: the same worker, with only the last 4 digits of bank and ID numbers. */
export const toEmployeeListView = (e: EmployeeRow) => {
  const view = toEmployeeView(e);
  return {
    ...view,
    bankAccount: masked(view.bankAccount),
    aadhaar: masked(view.aadhaar),
    pan: masked(view.pan),
    licence: masked(view.licence),
  };
};
