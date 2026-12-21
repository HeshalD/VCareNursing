import React, { useEffect, useState } from 'react';
import { Loader2, Trash2, AlertTriangle, X, ChevronDown, ChevronRight } from 'lucide-react';
import apiClient from '../../../api/api';

const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
const fmt = (v) => money.format(Number(v || 0));
const dayLabel = (iso) => {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', weekday: 'short' });
};
const STATE_STYLE = {
  PAID: 'bg-emerald-50 text-emerald-700',
  PART_PAID: 'bg-amber-50 text-amber-700',
  UNPAID: 'bg-red-50 text-red-700',
};
const STATE_LABEL = { PAID: 'Paid', PART_PAID: 'Part paid', UNPAID: 'Unpaid' };
const StatePill = ({ state }) => (
  <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${STATE_STYLE[state] || 'bg-slate-100 text-slate-600'}`}>
    {STATE_LABEL[state] || state}
  </span>
);

// One booking: its totals before → after, and every day whose paid amount changes.
const BookingImpact = ({ b }) => {
  const [open, setOpen] = useState(true);
  const statusChanged = b.status_before !== b.status_after;
  return (
    <div className="rounded-lg border border-slate-200">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-start justify-between gap-3 px-3 py-2 text-left hover:bg-slate-50">
        <div className="flex items-start gap-2">
          {open ? <ChevronDown className="mt-0.5 h-4 w-4 text-slate-400" /> : <ChevronRight className="mt-0.5 h-4 w-4 text-slate-400" />}
          <div>
            <p className="font-medium text-slate-800">Booking {b.booking_code}</p>
            {b.patient_name && <p className="text-xs text-slate-500">{b.patient_name}</p>}
          </div>
        </div>
        <div className="text-right text-xs text-slate-600">
          <p>Paid {fmt(b.amount_paid_before)} → <span className="font-semibold text-slate-800">{fmt(b.amount_paid_after)}</span></p>
          {b.days.length > 0 && <p>{b.days.length} day{b.days.length === 1 ? '' : 's'} · {fmt(b.days_unpaid_total)} unpaid again</p>}
          {statusChanged && <p className="font-medium text-red-600">Status {b.status_before} → {b.status_after}</p>}
          {Math.abs(b.earmark_before - b.earmark_after) >= 0.005 && <p>Reserved {fmt(b.earmark_before)} → {fmt(b.earmark_after)}</p>}
        </div>
      </button>
      {open && b.days.length > 0 && (
        <div className="max-h-64 overflow-y-auto border-t border-slate-100">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-slate-50 text-slate-500">
              <tr>
                <th className="px-3 py-1.5 text-left font-medium">Day</th>
                <th className="px-3 py-1.5 text-right font-medium">Invoice</th>
                <th className="px-3 py-1.5 text-right font-medium">Paid now</th>
                <th className="px-3 py-1.5 text-right font-medium">After delete</th>
              </tr>
            </thead>
            <tbody>
              {b.days.map((d) => (
                <tr key={d.daily_invoice_id} className="border-t border-slate-100">
                  <td className="px-3 py-1.5 text-slate-700">{dayLabel(d.service_date)}{d.day_status !== 'INVOICED' && <span className="ml-1 text-slate-400">({d.day_status.toLowerCase()})</span>}</td>
                  <td className="px-3 py-1.5 text-right text-slate-600">{fmt(d.amount)}</td>
                  <td className="px-3 py-1.5 text-right"><span className="mr-1.5 text-slate-600">{fmt(d.paid_before)}</span><StatePill state={d.state_before} /></td>
                  <td className="px-3 py-1.5 text-right"><span className="mr-1.5 font-medium text-slate-800">{fmt(d.paid_after)}</span><StatePill state={d.state_after} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

const ImpactBreakdown = ({ impact }) => {
  if (!impact.bookings?.length && Math.abs(impact.wallet_before - impact.wallet_after) < 0.005) return null;
  return (
    <div>
      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Bookings and days affected</p>
      <p className="mb-2 text-xs text-slate-500">
        Wallet balance {fmt(impact.wallet_before)} → <span className="font-medium text-slate-700">{fmt(impact.wallet_after)}</span>
      </p>
      <div className="space-y-2">
        {impact.bookings.map((b) => <BookingImpact key={b.booking_id} b={b} />)}
      </div>
    </div>
  );
};

// Super-admin confirmation for deleting a recorded payment. On open it asks the server for a
// dry run (everything is executed and rolled back) so the admin sees exactly what will be
// reversed - or why the delete is refused - before typing a reason and confirming.
const DeletePaymentModal = ({ receipt, onClose, onDeleted }) => {
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(null);
  const [blocked, setBlocked] = useState('');
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await apiClient.previewDeletePaymentReceipt(receipt.receipt_id);
        if (alive) setPreview(res?.data || null);
      } catch (err) {
        if (alive) setBlocked(err?.message || 'This payment cannot be deleted.');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [receipt.receipt_id]);

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await apiClient.deletePaymentReceipt(receipt.receipt_id, reason.trim(), password);
      onDeleted(res);
    } catch (err) {
      setError(err?.message || 'Delete failed. Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={busy ? undefined : onClose}>
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-2">
            <div className="rounded-full bg-red-100 p-2 text-red-600"><Trash2 className="h-4 w-4" /></div>
            <div>
              <h2 className="text-base font-semibold text-slate-800">Delete payment</h2>
              <p className="text-xs text-slate-500">Receipt {receipt.receipt_code} · {fmt(receipt.total_amount)}</p>
            </div>
          </div>
          <button onClick={onClose} disabled={busy} className="text-slate-400 hover:text-slate-600"><X className="h-4 w-4" /></button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm">
          {loading && (
            <div className="flex items-center gap-2 text-slate-400"><Loader2 className="h-4 w-4 animate-spin" /> Checking what this would affect…</div>
          )}

          {!loading && blocked && (
            <div className="flex gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-red-700">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>{blocked}</p>
            </div>
          )}

          {!loading && preview && (
            <>
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">This will permanently</p>
                <ul className="list-disc space-y-1 pl-5 text-slate-700">
                  {preview.effects.map((e, i) => <li key={i}>{e}</li>)}
                </ul>
              </div>

              {preview.reopened?.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800">
                  <p className="font-medium">
                    This money was already spent from the wallet. {fmt(preview.reopened.reduce((s, x) => s + Number(x.amount || 0), 0))} of
                    wallet payments ({preview.reopened.length}) will be reversed, so the days below become unpaid again.
                  </p>
                </div>
              )}

              {preview.impact && <ImpactBreakdown impact={preview.impact} />}

              {preview.warnings?.length > 0 && (
                <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800">
                  {preview.warnings.map((w, i) => <p key={i}>{w}</p>)}
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-400">Reason (required)</label>
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={2}
                  placeholder="Why is this payment being deleted?"
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-red-400 focus:ring-2 focus:ring-red-100"
                />
                <p className="mt-1 text-xs text-slate-400">This cannot be undone. The reason is kept in the audit log.</p>
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-400">Your password (required)</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="Confirm with your login password"
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-red-400 focus:ring-2 focus:ring-red-100"
                />
              </div>

              {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700">{error}</p>}
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
          <button onClick={onClose} disabled={busy} className="rounded-lg border border-slate-200 px-4 py-1.5 text-sm text-slate-600 hover:bg-slate-50">
            {preview ? 'Cancel' : 'Close'}
          </button>
          {preview && (
            <button
              onClick={confirm}
              disabled={busy || reason.trim().length < 3 || !password}
              className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} Delete payment
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default DeletePaymentModal;
