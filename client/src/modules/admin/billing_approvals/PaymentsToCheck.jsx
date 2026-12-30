import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { money, day } from './format';

// Payments the system could not match (backend/services/paymentReviews.js). The money is already in
// the client's wallet: put it on a booking, or leave it there.

const REASON = {
  UNMATCHED: 'The client has nothing unpaid and no recent quotation, so this may be an advance or a mistake.',
  UNSURE: 'It fits more than one booking, and the person recording it was not sure which.',
  EXTRA: 'The client paid more than their finished booking owed. This is the extra.',
};

const Row = ({ r, busy, onResolve }) => {
  const [booking, setBooking] = useState(r.bookings.length === 1 ? r.bookings[0].booking_id : '');
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-4 sm:flex sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0 space-y-1.5">
        <p className="text-sm font-semibold text-slate-900">
          <Link className="hover:underline" to={`/admin/users/${r.client_id}/detail`}>{r.client_name}</Link>
          {r.client_code && <span className="font-normal text-slate-500"> · {r.client_code}</span>}
        </p>
        <p className="text-sm text-slate-600">{REASON[r.review_reason]}</p>
        {r.notes && <p className="text-sm text-slate-600">Note: {r.notes}</p>}
        <p className="text-xs text-slate-500">
          Paid {day(r.payment_date)} · {r.payment_method.replace(/_/g, ' ').toLowerCase()}
          {r.reference_number ? ` · ref ${r.reference_number}` : ''} · recorded by {r.recorded_by_name}
          {r.slip_url && <> · <a className="text-blue-600 hover:underline" href={r.slip_url} target="_blank" rel="noreferrer">View slip</a></>}
        </p>
      </div>
      <div className="mt-3 shrink-0 space-y-2 sm:mt-0 sm:w-64 sm:text-right">
        <p className="text-lg font-semibold tabular-nums text-slate-900">{money(r.amount)}</p>
        {r.bookings.length > 0 && (
          <>
            <select aria-label="Booking" value={booking} onChange={(e) => setBooking(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm">
              <option value="">Choose a booking</option>
              {r.bookings.map((b) => (
                <option key={b.booking_id} value={b.booking_id}>
                  {b.booking_code}{b.patient_name ? ` · ${b.patient_name}` : ''} · {b.owed > 0.5 ? `owes ${money(b.owed)}` : 'nothing owed'}
                </option>
              ))}
            </select>
            <button type="button" disabled={busy || !booking} onClick={() => onResolve(r, booking)}
              className="w-full rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50">
              Put on this booking
            </button>
          </>
        )}
        <button type="button" disabled={busy} onClick={() => onResolve(r, null)}
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">
          Leave in the wallet
        </button>
      </div>
    </li>
  );
};

export default function PaymentsToCheck({ rows, busyId, onResolve }) {
  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white py-14 text-center">
        <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-500" />
        <p className="mt-2 text-sm text-slate-500">No payments to check.</p>
      </div>
    );
  }
  return <ul className="space-y-3">{rows.map((r) => <Row key={r.record_id} r={r} busy={busyId === r.record_id} onResolve={onResolve} />)}</ul>;
}
