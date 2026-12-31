<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Entering a missed bill in Billing & POS

Both `POST /api/v1/billing/cart/checkout` and `POST /api/v1/billing/invoices`
accept an optional `invoiceDate` calendar date (`YYYY-MM-DD`). Omit it to bill
now. For example, when entering yesterday's missed cash bill on 24 November:

```json
{
  "invoiceDate": "2026-11-23",
  "paymentMode": "CASH"
}
```

This checkout payload creates a bill dated 23 November, with an invoice number
such as `INV-20261123-001`. The checkout response includes `invoice.invoiceDate`
and `invoice.createdAt`. Invoice date filters, sales summaries and exports use
the selected bill date. Checkout payment dates, payment numbers and customer
ledger entries also use that date, so entering a missed sale and its payment
contributes to that day's sales and collections. Creation time and inventory
movement recording time retain the actual entry time. Later ledger balances are
adjusted when entering a past transaction; current customer balances remain
consistent. Use `CREDIT` for an unpaid past sale and record any later collection
separately through the payment endpoint using its actual payment date.
The invoice, checkout payments, dated ledger changes, and cart clearing are
committed together; a failed checkout rolls them back together.
Invalid dates and dates after today in `Asia/Kolkata` return HTTP 400. There is
no database migration required; the existing invoice date field is used.

Frontend integration (the frontend source is maintained separately): place a
**Bill date** control above cart items, visible even when the cart is empty.
Offer **Today**, **Yesterday**, and **Custom date** shortcuts. Use a labelled
`<input type="date">` for custom input, with `max` set to today's Indian calendar
date. Compute yesterday using calendar arithmetic, including month/year changes.
Show the complete chosen date beside each shortcut. Keep the selection while
adding products or changing customers; send it as `invoiceDate` at checkout.
Reset to Today after successful checkout or clearing the cart.

For past dates, show the inline helper: “Adding a missed bill for 23 Nov 2026.
Checkout payments will also be recorded for this date.” Repeat the selected date
in the checkout confirmation and receipt; show “Recorded on” separately when needed.
Payment lists and receipts must display `paymentDate`, ledger views must display
`entryDate`, and invoice views must display `invoiceDate`. Use `createdAt` only
for the actual entry timestamp. Previously saved payments are not automatically
redated, since they can include genuine later collections.
Associate validation errors with the date input, keep keyboard focus visible,
and announce selection/error changes to screen readers. Do not compute the
input value with `toISOString()` on local midnight, which can change the date
in India. This backend repository does not contain the Billing & POS UI.

## Production batches and quality checks

Used by both companies, each with its own batches and numbers. All routes are
under `/api/v1/production` and need the `X-Company-Id` header; full request and
response details are in `/api/docs`.

| Route | Use |
| --- | --- |
| `GET /overview?days=7` | Stat cards, this month's cost split, daily trend |
| `GET /batches` | List: `search`, `status`, `shift`, `quality`, dates, sorting, paging |
| `GET /batches/next-number` | Suggested number for the New Batch form |
| `GET /batches/export` | CSV of the filtered batches |
| `POST /batches`, `PATCH /batches/:id`, `DELETE /batches/:id` | Start, edit, delete |
| `POST /batches/:id/complete`, `/halt`, `/resume` | Change status |
| `GET`, `POST /quality-checks`, `PATCH`, `DELETE /quality-checks/:id` | Water tests |

- Send `costs` (`rawWater`, `electricity`, `labor`, ...) to fill the cost
  breakdown. With only `totalCost`, the difference goes to `others`.
- Do not send `result` with a quality check: pass or fail comes from the readings.
- Send `remarks: ""` to clear a note. A field you leave out is not changed.
- A batch's `quality` is the result of its latest check, by test date.
- Completing a batch does not change product stock.
- Products and safe ranges are in `src/production/production.constants.ts`. Keep
  them in step with the frontend's `Production.constants.ts`.

## Employees, attendance and salary

The API behind the three HR pages. Super Admin only. All routes are under
`/api/v1` and need the `X-Company-Id` header; full request and response details
are in `/api/docs`.

| Route | Use |
| --- | --- |
| `GET /employees` | All workers, with missing documents and today's leave; numbers masked |
| `GET /employees/:id` | One worker with full bank and ID numbers, for the edit form |
| `POST /employees`, `PATCH /employees/:id` | Add, edit, mark as left (`leftOn`), bring back (`leftOn: null`) |
| `GET`, `POST /leaves`, `PATCH /leaves/:id/status` | Leave: list, ask, approve, reject, undo |
| `GET /attendance?month=2026-12` | Each worker's totals and daily marks |
| `PUT /attendance` | Mark one or many workers for a day; `mark: null` removes it |
| `GET`, `POST /attendance/overtime`, `PATCH /attendance/overtime/:id/status` | Extra hours: list by month, add, approve, reject, undo |
| `GET /salary?month=2026-12` | Each worker's payslip and payment |
| `PUT /salary/adjustments` | Bonus or cut for one month; both 0 removes it |
| `POST /salary/payments`, `DELETE /salary/payments/:id` | Mark as paid, mark as not paid |
| `GET`, `POST /salary/advances`, `DELETE /salary/advances/:id` | Advances and loans |
| `GET /salary/advances/preview` | How much of an advance one salary can return |

- Pay is worked out on every read. Paying a month saves the payslip, and later
  changes do not touch it. Mark it as not paid to work it out again.
- Send the `net` the user saw as `amount` when paying. If the pay has changed
  since, the answer is 409 and nobody is saved.
- Approving a leave marks its working days in Attendance and takes them from
  `leaveBalance`. Undo gives both back.
- A half day or absence on a Sunday or holiday never cuts a monthly salary.
- Pay rules are in `src/hr/pay-math.ts`; shift, holidays and rates in
  `src/hr/hr.constants.ts`. Keep both in step with the frontend, and add the
  holidays of every new year.

## Business report

`GET /api/v1/reports/business?dateFrom=2026-12-01&dateTo=2026-12-31` returns
everything on the Reports page: `kpis`, `trend`, `products`, `topCustomers`,
`delivery`, `income`, `expense` and `gst`. Super Admin only; it needs the
`X-Company-Id` header. Both dates are India business days, 400 days at most.

- Each KPI has `current` and `prev`, the same number of days just before.
- Revenue is before GST. Cancelled bills are left out.
- Profit is revenue minus three costs: approved and paid expenses, petty cash
  spent (`Petty cash`) and salaries (`Salary`). Do not enter petty cash or
  salaries again under Expenses, or they count twice.
- A salary counts on the day it was paid, with any advance it returned. Giving
  the advance is not a cost. Enter provident fund payments under Expenses.
- `FAILED` deliveries are still pending, but an attempt failed.
- Old bills saved without items are in the revenue, but in no product.
- `outstanding` is what the customer owes now, not at the end of the period.

## Customer dues in receipts and day closing

`GET /api/v1/billing/day-closing?date=2026-11-24` returns the billing summary
plus `customerWiseSales` and `customerTotals`. It also accepts `dateFrom` and
`dateTo` for a range, and defaults to today in `Asia/Kolkata`. Read all report
sections from this response so they share the same database snapshot.

Each customer row includes `customerId`, `customerName`, `customerCode`,
`invoiceCount`, `totalBilled`, `cash`, `upi`, `card`, `bank`, `totalCollected`,
`creditSales`, `oldBalance`, `newBalance`, and `adjustments`.

- `oldBalance`: full account balance before the selected period.
- `newBalance`: full account balance at the end of that period.
- `creditSales`: unpaid portion of this period's invoices as of period end.
- `adjustments`: signed non-sale/non-collection account movements, when present.
- `customerTotals`: sums of the displayed customer rows, including payment-only
  customers; these are not a company-wide outstanding total.

Balances include carried dues even if there was no ledger row before the day.
Subsequent transactions are excluded from historical opening and closing dues.
Walk-in invoices stay separate even when their names match.

For the screenshot example, a fully paid ₹300 invoice with ₹1,870 previous due
must show:

| Customer | Billed | Collected | Old Balance | New Balance |
| -------- | -----: | --------: | ----------: | ----------: |
| deva     |   ₹300 |      ₹300 |      ₹1,870 |      ₹1,870 |

The relationship is `newBalance = oldBalance + totalBilled - totalCollected + adjustments`.
Collecting ₹2,170 instead would clear both the current bill and previous due,
giving a new balance of ₹0.

Checkout now also returns `customerBalance` for registered customers (null for
walk-ins): `previousOutstanding`, `currentInvoiceAmount`, `paidForCurrentInvoice`,
`paidTowardPrevious`, `totalReceived`, `remainingOutstanding`, and `effectiveDate`.
Use these values for the receipt's account summary. The invoice's `balanceDue`
describes only that invoice and can be zero while the customer still owes money.

`GET /api/v1/billing/invoices/:id` returns the same `customerBalance` for a saved
bill, as it stood when the bill was made, so a reprint matches the first receipt.
It is null for walk-ins, cancelled bills and bills without a ledger entry.

Frontend integration: load the day-closing endpoint when opening or refreshing
the report. Map the two balance columns directly to `oldBalance` and `newBalance`.
Use labels **Opening due** and **Closing due**, with helpers “Before this period”
and “After bills and collections”. Keep the customer's old due visible when a
new bill is paid. Show actual zero balances as ₹0; use “Credit” for negative
account balances. Show an Adjustments column only when any row has adjustments.
Use the server totals and the same response for printing. Display loading or
an error/retry state instead of substituting missing balances with zero.
On the receipt, show **Previous due**, **This bill**, **Received**, and
**Remaining account due** together. A Paid invoice badge refers to the current
bill; show “Account cleared” only when the full account due is zero.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
