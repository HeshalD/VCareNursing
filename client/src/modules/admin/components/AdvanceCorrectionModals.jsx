import React, { useState } from 'react';
import { Loader2, X, Pencil, Trash2 } from 'lucide-react';
import apiClient from '../../../api/api';

// Shared by the Advance Requests page and the staff details page.
// Gated by the ADVANCE_CORRECT permission at the call site.

export const advanceDateInputValue = (v) => {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });
};

const todayValue = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });
const money = (n) => `Rs. ${Number(n || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const Shell = ({ title, onClose, busy, children, footer }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div className="absolute inset-0 bg-black/30" onClick={() => { if (!busy) onClose(); }} />
    <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-md border border-slate-200 overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
        <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
        <button onClick={() => { if (!busy) onClose(); }} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-md transition-colors">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="px-5 py-4 space-y-4">{children}</div>
      <div className="flex items-center gap-2 px-5 py-4 border-t border-slate-200 bg-slate-50">{footer}</div>
    </div>
  </div>
);

const fieldCls = 'w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 outline-none focus:ring-2 focus:ring-blue-100 focus:border-blue-500 transition-colors';
const cancelCls = 'flex-1 px-4 py-2 border border-slate-200 text-slate-700 rounded-lg text-sm font-medium hover:bg-slate-100 transition-colors';

// advance: { advance_id, staff_name, amount, date (any date string), code }
export const EditAdvanceModal = ({ advance, onClose, onDone }) => {
  const origDate = advanceDateInputValue(advance.date);
  const [amount, setAmount] = useState(String(advance.amount ?? ''));
  const [date, setDate] = useState(origDate);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const amountChanged = Number(amount) !== Number(advance.amount);
  const dateChanged = date !== origDate;

  const submit = async () => {
    if (!(Number(amount) > 0)) { setError('Enter a valid amount.'); return; }
    if (!date) { setError('Pick a date.'); return; }
    if (!amountChanged && !dateChanged) { setError('Change the amount or the date first.'); return; }
    if (!reason.trim()) { setError('Enter a reason for the change.'); return; }
    try {
      setBusy(true);
      setError('');
      const payload = { reason: reason.trim() };
      if (amountChanged) payload.amount = Number(amount);
      if (dateChanged) payload.date = date;
      await apiClient.correctAdvance(advance.advance_id, payload);
      onDone();
    } catch (err) {
      setError(err?.message || 'Failed to update the advance');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell
      title="Edit advance"
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button onClick={onClose} disabled={busy} className={cancelCls}>Cancel</button>
          <button
            onClick={submit}
            disabled={busy}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-500 transition-colors disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Pencil className="w-4 h-4" />}
            {busy ? 'Saving…' : 'Save changes'}
          </button>
        </>
      )}
    >
      <p className="text-xs text-slate-500">
        {advance.staff_name ? <><b className="text-slate-700">{advance.staff_name}</b> · </> : null}
        {advance.code ? `${advance.code} · ` : ''}currently {money(advance.amount)} on {origDate || '—'}
      </p>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Amount (Rs.)</label>
          <input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => { setAmount(e.target.value); setError(''); }} className={fieldCls} />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Date given</label>
          <input type="date" max={todayValue()} value={date} onChange={(e) => { setDate(e.target.value); setError(''); }} className={fieldCls} />
        </div>
      </div>
      {amountChanged && Number(amount) > 0 && (
        <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          The staff member's wallet balance and earnings will {Number(amount) > Number(advance.amount) ? 'drop' : 'rise'} by{' '}
          <b>{money(Math.abs(Number(amount) - Number(advance.amount)))}</b>.
        </p>
      )}
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1">Reason</label>
        <input type="text" value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }} placeholder="e.g. Typed the wrong amount" className={fieldCls} />
      </div>
      {error && <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-sm text-red-700">{error}</div>}
    </Shell>
  );
};

export const DeleteAdvanceModal = ({ advance, onClose, onDone }) => {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (!reason.trim()) { setError('Enter a reason for deleting.'); return; }
    try {
      setBusy(true);
      setError('');
      await apiClient.deleteAdvance(advance.advance_id, reason.trim());
      onDone();
    } catch (err) {
      setError(err?.message || 'Failed to delete the advance');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell
      title="Delete advance"
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button onClick={onClose} disabled={busy} className={cancelCls}>Cancel</button>
          <button
            onClick={submit}
            disabled={busy}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-red-600 text-white rounded-lg text-sm font-medium hover:bg-red-500 transition-colors disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
            {busy ? 'Deleting…' : 'Delete advance'}
          </button>
        </>
      )}
    >
      <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
        This removes the {money(advance.amount)} advance
        {advance.staff_name ? <> given to <b>{advance.staff_name}</b></> : null} as if it never happened.
        The amount goes back to their wallet balance and earnings, and the advance is removed from the staff wallet history and the transactions ledger. This cannot be undone.
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1">Reason</label>
        <input type="text" value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }} placeholder="e.g. Recorded by mistake" className={fieldCls} />
      </div>
      {error && <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-sm text-red-700">{error}</div>}
    </Shell>
  );
};
