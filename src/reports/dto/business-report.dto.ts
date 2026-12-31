import { ApiProperty } from '@nestjs/swagger';
import { DeliveryOrderStatus } from '@prisma/client';
import { IsDateString } from 'class-validator';

export class BusinessReportQueryDto {
  @ApiProperty({
    example: '2026-12-01',
    description: 'First business day (YYYY-MM-DD, India time).',
  })
  @IsDateString()
  dateFrom: string;

  @ApiProperty({
    example: '2026-12-31',
    description: 'Last business day, inclusive (YYYY-MM-DD).',
  })
  @IsDateString()
  dateTo: string;
}

/** This period next to the equally long period just before it. */
export interface Compared {
  current: number;
  prev: number;
}

export type DeliveryReportStatus = keyof typeof DeliveryOrderStatus | 'FAILED'; // still pending, but an attempt failed

export interface GstRateRow {
  rate: number; // 0 = billed without GST
  bills: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  tax: number;
}

export interface GstBuyerTotal {
  bills: number;
  taxable: number;
  tax: number;
}

export interface BusinessReport {
  period: { from: string; to: string; days: number };
  kpis: {
    revenue: Compared; // before GST
    profit: Compared; // revenue - expenses, petty cash and salaries
    bills: Compared;
    customers: Compared;
    deliveries: Compared;
  };
  trend: {
    date: string;
    revenue: number;
    orders: number;
    cost: number;
    profit: number;
  }[];
  products: {
    id: string;
    product: string;
    category: string;
    unitsSold: number;
    revenue: number;
    prevRevenue: number;
  }[];
  topCustomers: {
    id: string;
    name: string;
    type: string;
    orders: number;
    revenue: number;
    outstanding: number; // owed today, not at the end of the period
    lastOrder: string;
  }[];
  delivery: { status: DeliveryReportStatus; count: number }[];
  income: { category: string; amount: number }[];
  expense: { category: string; amount: number }[]; // with 'Petty cash' and 'Salary'
  gst: {
    rates: GstRateRow[];
    // GST bills only, split by whether the customer has a GST number
    registered: GstBuyerTotal;
    unregistered: GstBuyerTotal;
  };
}
