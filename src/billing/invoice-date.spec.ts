import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { InvoiceType } from '@prisma/client';
import { CreateInvoiceDto } from './dto/billing.dto';
import { CheckoutCartDto } from './dto/cart.dto';
import { resolveInvoiceDate } from './invoice-date';

describe('Bill dates', () => {
  const now = new Date('2026-11-24T10:30:00.000Z');

  it('preserves the current timestamp when no date is selected', () => {
    expect(resolveInvoiceDate(undefined, now)).toEqual(now);
  });

  it.each(['2026-11-24', '2026-11-23', '2024-02-29'])(
    'accepts today or a valid past date: %s',
    (date) => {
      expect(resolveInvoiceDate(date, now).toISOString()).toBe(
        `${date}T00:00:00.000Z`,
      );
    },
  );

  it.each([
    '',
    '23/11/2026',
    '2026-2-03',
    '2026-02-29',
    '2026-04-31',
    '2026-13-01',
    '2026-11-23T12:00:00Z',
    '2026-11-25',
  ])('rejects an invalid or future date: %s', (date) => {
    expect(() => resolveInvoiceDate(date, now)).toThrow(BadRequestException);
  });

  it('uses the Indian business day across UTC midnight and year boundaries', () => {
    const indianNewYear = new Date('2026-12-31T18:30:00.000Z');
    expect(resolveInvoiceDate('2027-01-01', indianNewYear)).toEqual(
      new Date('2027-01-01T00:00:00.000Z'),
    );
    expect(() => resolveInvoiceDate('2027-01-02', indianNewYear)).toThrow(
      'Bill date cannot be in the future.',
    );
    expect(() =>
      resolveInvoiceDate('2027-01-01', new Date('2026-12-31T18:29:59.000Z')),
    ).toThrow(BadRequestException);
  });

  describe.each([
    { metatype: CheckoutCartDto, body: {} },
    {
      metatype: CreateInvoiceDto,
      body: {
        invoiceType: InvoiceType.WALK_IN,
        walkInName: 'Walk-in customer',
        items: [{ productId: 'product-1', quantity: 1, unitPrice: 10 }],
      },
    },
  ])('$metatype.name request validation', ({ metatype, body }) => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });

    it('accepts the calendar date sent by a date input', async () => {
      await expect(
        pipe.transform(
          { ...body, invoiceDate: '2026-11-23' },
          { type: 'body', metatype },
        ),
      ).resolves.toMatchObject({ invoiceDate: '2026-11-23' });
    });

    it.each(['2026-02-29', '2026-11-23T12:00:00Z', ''])(
      'rejects malformed input %s through the API validation pipe',
      async (invoiceDate) => {
        await expect(
          pipe.transform({ ...body, invoiceDate }, { type: 'body', metatype }),
        ).rejects.toThrow(BadRequestException);
      },
    );
  });
});
