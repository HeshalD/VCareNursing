# Plan: Quotations for ongoing bookings

Status: built 2026-12-03 (uncommitted, not deployed). Tested in the backend on a database copy and the client builds; not yet clicked through in a browser.

## 1. Goal

From the client detail page's action menu, an admin picks an ongoing booking and quotes care/shift charges, products and rentals, without creating a service request. The client pays against that quotation.

## 2. Decisions

| Topic | Decision |
|---|---|
| Different care/shift rate | Quotation changes nothing. Admin clicks "Apply this rate"; effective immediately |
| Arrears | Cleared first; shown on the payment screen and the PDF |
| Products | Per quotation: invoice on accept/payment (default) or "Already delivered, bill now" |
| Care money | Reserved (earmarked) for the booking |
| Pay from wallet | Unreserved money; permitted override for other bookings' money, with a reason |
| Registration fee | Renewals only |

**A booking quotation's care/shift part is a request for an advance.** It posts no ledger charge. Days and shifts are still invoiced from the booking's own rate and draw from the wallet.

Choices made in this plan (change if wrong):
- Eligible bookings: `PENDING`, `SCHEDULED`, `ACTIVE`, `PAUSED`, `OVERDUE`. Not cancelled, terminated or completed.
- No "combined invoice" document for booking quotations, since care is invoiced per day. Payments produce receipts as usual.
- Several booking quotations may exist for one booking; each tracks its own paid amount.

## 3. Data model (`backend/migrate.js`)

- `quotations.quote_purpose VARCHAR(20) NOT NULL DEFAULT 'REQUEST'`; new value `BOOKING`.
- A `BOOKING` quote has `booking_id` and `client_id` set and `request_id` NULL. This applies even when the booking has a service request.
- `quotations.bill_products_now BOOLEAN NOT NULL DEFAULT false`.
- `quotations.rate_applied_at`, `rate_applied_by`.
- New table `quote_wallet_applications`: `quote_id` (cascade), `booking_id`, `client_id`, `amount`, `from_unreserved`, `from_other_bookings`, `source_breakdown JSONB`, `reason`, `applied_by`, `applied_at`.

Rows with `quote_purpose = 'REQUEST'` behave exactly as today.

## 4. Rules a booking quotation must not break

- Never write `service_requests.status` or `active_quote_id`.
- Never write `bookings.amount_quotated` or any booking rate (except through "Apply this rate").
- Never invoice products on creation unless `bill_products_now` is true.

Places that do these things today:

| Where | Today | Change |
|---|---|---|
| `quoteController.generateAndSendPDF`, `generatePdfOnly` | Set request `PENDING` and `active_quote_id` | Skip for `BOOKING` |
| `paymentTrackingController.recordPayment`, `recordAllocatedPayment` | Overwrite `bookings.amount_quotated` | Skip for `BOOKING` |
| `quoteController.invoiceCompanionIfBooked` | Invoices companion products at once | For `BOOKING`, only if `bill_products_now` |
| `invoiceAmountEdits` (near line 265) | Writes `amount_quotated` on quote edit | Skip for `BOOKING` |

## 5. Stages

Each stage is tested on a local copy of production and deployed only on approval.

### Stage 1: create, view, send

Backend
- `createModularQuotation`: accept `booking_id` + `quote_purpose: 'BOOKING'`. Check the booking is eligible and take `client_id` from it. Companion product quotes inherit purpose, booking and client. A products-only booking quote is a `PRODUCT` quote with the booking and no parent.
- Replace the inner `JOIN service_requests` with a left join, falling back to the quote's client and the booking's patient and service type, in: `getClientQuotes`, `getQuoteWithLineItems`, `generateAndSendPDF`, `generatePdfOnly`, `renderQuotePdfBuffer`, `listCombinedInvoices` and `clientController` (client detail quotes ~451, history ~1295/1310). Review the others in `quoteController`, `searchController`, `clientPortalDocsController`, `invoiceController` (~137) and `ledgerHealth`. One shared SQL fragment is better than repeating the fallback.
- WhatsApp recipient: the client's billing name and mobile when there is no request.
- `estimateTemplate`: show booking code, an "advance payment" note, and "Outstanding on this booking: Rs. X; payments clear this first" (booking ledger balance plus unpaid product invoices on the booking).

Frontend
- `CreateQuotationDrawer`: first step offers "For an ongoing booking". Picking one fills service model and current rate (daily for live-in/visiting, shift for shift-based) and shows arrears. Add the "bill now" tick box.
- Client page Quotes tab: show a "Booking quote" tag and booking link.

### Stage 2: pay by cash, bank or cheque

- `recordPayment` and `recordAllocatedPayment`: when `quote_purpose = 'BOOKING'`, take `client_id` from the quote. Do not call `getOrCreateClientProfileForQuotation`, which throws without a service request.
- `quotation.booking_id` is already passed as the earmark, so care money is reserved and arrears are settled by `settleQuoteBookingFromWallet`.
- Products-only quotes: the Pay button must open the same allocation form (today the payment drawer lists service quotes only).
- Add an "Accept products" action on the client page for unpaid, unbilled products (reuses `acceptProductQuoteCore`).
- `PaymentAllocationModal`: show "Rs. X of this will clear arrears; Rs. Y reserved for upcoming care".
- Skip `ensureCombinedInvoice` for booking quotes.

### Stage 3: pay from the wallet

**This is new logic.** The existing `takeFromWallet` spends money out of the wallet; here money stays in the wallet and only its reservation moves.

- New `walletService.reserveForBooking(client, { client_id, booking_id, amount, allowOtherEarmarks })`: lock the wallet; take unreserved money first, then (override only) other bookings' reservations, largest first; raise this booking's `wallet_earmarked`. `wallet_balance` does not change and no cash transaction is written.
- Money already reserved for this booking is not offered, so it cannot be counted as paid twice.
- Record it in `quote_wallet_applications`, then call `settleBookingOutstandingFromWallet`.
- A quote's paid amount becomes verified `payment_tracking` **plus** wallet applications. Use one helper everywhere that total is read: `getPaymentProgress`, both record-payment functions, `updateQuoteLineItems` (lock after payment), client page, quote list, `getQuotesByRequest`.
- Do not add these to `payment_tracking`: it would look like new cash in payment totals.
- Applies to the care/shift part. Products are invoiced first and paid with the existing wallet-pay flow.
- Permissions: `INVOICE_PAY_FROM_WALLET` for unreserved money; new `QUOTATION_USE_RESERVED_WALLET` for the override. Reason required, activity logged.

### Stage 4: apply the quoted rate

- "Apply this rate" button on a booking quote, gated by `BOOKING_UPDATE_RATE`, with a confirm dialog showing old and new rate and "takes effect from the next day invoiced".
- Updates `bookings.daily_rate` or `shift_rate` through the same logic as `updateBookingRates`; stamps `rate_applied_at/by`.
- Staff pay rates are not touched.

### Stage 5: registration fee renewals

- First fix renewals showing as overpaid (`recordRegFeeInvoiceDebit` skips when any earlier registration debit exists).
- Then offer the fee line only when the client's registration has expired. Confirm how expiry is stored before relying on `reg_fee_status`.
- Until this ships, booking quotations have no registration fee line (enforce on the server).

## 6. Edge cases to test

- Direct booking and wallet-created booking (no service request).
- Booking from a service request: request status, active quote, quoted amount and default staff pay unchanged after create, send, download and pay.
- Booking with arrears: paying a quote clears arrears first and the figures shown match.
- Part payment, overpayment, rejected payment.
- Booking terminated with unused reserved money, including money moved by the override.
- Booking whose reservation was taken by an override goes overdue correctly.
- Booking deletion: already removes quotes by `booking_id`; confirm wallet applications go too and reservations are released correctly.
- "Bill now" on and off; rental unit no longer available at acceptance.
- Edit a booking quote: before payment allowed, after cash or wallet payment refused. Note `updateQuoteLineItems` rewrites lines without `product_id`, so keep product lines on the companion quote.
- Existing request quotations behave as before (`npm test`, plus new tests for `reserveForBooking` and paid totals).
- Ledger health run shows no new findings.

## 7. Not in scope

The side effects of re-quoting an already-booked **service request** stay as they are. Worth a follow-up: block it and point admins to booking quotations.
