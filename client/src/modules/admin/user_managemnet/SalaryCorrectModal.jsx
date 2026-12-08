import React, { useEffect, useState } from 'react';
import { Loader2, Pencil, AlertCircle, Trash2, Undo2 } from 'lucide-react';
import apiClient from '../../../api/api';

const money = (n) => `Rs ${Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const fmtDay = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const inputCls = 'w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100';
const isAmount = (v) => v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;

// Correct the salary on the paid shifts of the picked dates: one amount for all, and/or
// per shift. Rows left blank or unchanged are not touched. `run` wraps each API call
// with the admin token.
const SalaryCorrectModal = ({ staffProfileId, staffName, dates, canRemove, run, onClose, onDone }) => {
  const [rows, setRows] = useState(null);
  const [amounts, setAmounts] = useState({});
  const [allAmount, setAllAmount] = useState('');
  const [reason, setReason] = useState('');
  const [removed, setRemoved] = useState({});
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    run(() => apiClient.getStaffPaidSalaryDays(staffProfileId, { dates }))
      .then((res) => setRows(res?.data?.days || []))
      .catch((err) => { setRows([]); setError(err?.message || 'Failed to load paid days'); });
    // Loaded once for the dates the modal was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyToAll = (value) => {
    setAllAmount(value);
    setAmounts(Object.fromEntries((rows || []).map((r) => [r.attendance_id, value])));
  };

  const toRemove = (rows || []).filter((r) => removed[r.attendance_id]);
  const entered = (rows || []).filter((r) => !removed[r.attendance_id] && (amounts[r.attendance_id] ?? '') !== '');
  const invalid = entered.some((r) => !isAmount(amounts[r.attendance_id]));
  const changed = entered.filter((r) => isAmount(amounts[r.attendance_id]) && Number(amounts[r.attendance_id]) !== Number(r.salary_amount));
  const net = changed.reduce((s, r) => s + Number(amounts[r.attendance_id]) - Number(r.salary_amount), 0)
    - toRemove.reduce((s, r) => s + Number(r.salary_amount), 0);
  const canSubmit = (changed.length > 0 || toRemove.length > 0) && !invalid && reason.trim()
    && (toRemove.length === 0 || password) && !busy;

  const submit = async () => {
    setBusy(true); setError('');
    try {
      // Removal first: a wrong password stops everything before any amount changes.
      if (toRemove.length > 0) {
        await run(() => apiClient.revokeStaffSalaryRange(staffProfileId, {
          attendance_ids: toRemove.map((r) => r.attendance_id), reason: reason.trim(), password,
        }));
      }
      if (changed.length > 0) {
        try {
          await run(() => apiClient.correctStaffSalaryDays(staffProfileId, {
            items: changed.map((r) => ({ attendance_id: r.attendance_id, new_amount: Number(amounts[r.attendance_id]) })),
            reason: reason.trim(),
          }));
        } catch (err) {
          if (toRemove.length > 0) {
            setError(`The removal was saved, but the amount changes failed: ${err?.message || 'unknown error'}. Close this window and try the amounts again.`);
            setBusy(false);
            setRows((rs) => rs.filter((r) => !removed[r.attendance_id]));
            setRemoved({});
            return;
          }
          throw err;
        }
      }
      onDone();
    } catch (err) {
      setError(err?.message || 'Failed to correct the salaries');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl shadow-xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start gap-3 mb-4">
          <div className="p-2 bg-blue-100 rounded-xl"><Pencil className="h-5 w-5 text-blue-600" /></div>
          <div>
            <h3 className="text-lg font-bold text-slate-900">Correct daily salaries</h3>
            <p className="text-sm text-slate-500">
              Changes what {staffName || 'this staff member'} was paid for these days. The days stay paid. Client invoices and the daily rate are not changed.
            </p>
          </div>
        </div>

        {error && (
          <div className="mb-4 bg-rose-50 border border-rose-200 text-rose-700 px-3 py-2 rounded-xl text-sm flex items-center gap-2">
            <AlertCircle className="h-4 w-4 flex-shrink-0" /> {error}
          </div>
        )}

        {rows === null ? (
          <div className="py-8 flex justify-center text-slate-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
        ) : rows.length === 0 ? (
          <div className="mb-4 rounded-xl bg-slate-50 border border-slate-200 px-3 py-3 text-sm text-slate-500">No paid salary days on the selected dates.</div>
        ) : (
          <>
            {rows.length > 1 && (
              <div className="mb-3">
                <label className="block text-xs font-medium text-slate-600 mb-1">Set all {rows.length} to (Rs.)</label>
                <input type="number" min="0" step="0.01" value={allAmount} onChange={(e) => applyToAll(e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputCls} />
              </div>
            )}
            <div className="mb-4 rounded-xl border border-slate-200 overflow-hidden">
              <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
                {rows.map((r) => (
                  <div key={r.attendance_id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-800">{fmtDay(r.service_date)}</div>
                      <div className="text-xs text-slate-400 truncate">
                        {[r.booking_code || 'Booking', r.shift_label, r.client_name].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <span className="text-xs text-slate-500 tabular-nums">{money(r.salary_amount)} →</span>
                      {removed[r.attendance_id] ? (
                        <span className="w-28 text-center text-xs font-semibold text-rose-600">Will be removed</span>
                      ) : <input
                        type="number" min="0" step="0.01"
                        aria-label={`New salary for ${r.service_date}`}
                        value={amounts[r.attendance_id] ?? ''}
                        onChange={(e) => setAmounts((p) => ({ ...p, [r.attendance_id]: e.target.value }))}
                        onWheel={(e) => e.currentTarget.blur()}
                        className={`${inputCls} !w-28 tabular-nums`}
                      />}
                      {canRemove && (
                        <button type="button" title={removed[r.attendance_id] ? 'Keep this salary' : 'Remove this salary'}
                          onClick={() => setRemoved((p) => ({ ...p, [r.attendance_id]: !p[r.attendance_id] }))}
                          className={`rounded-lg p-1.5 ${removed[r.attendance_id] ? 'bg-rose-100 text-rose-600' : 'text-slate-400 hover:bg-rose-50 hover:text-rose-600'}`}>
                          {removed[r.attendance_id] ? <Undo2 className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between bg-slate-50 px-3 py-2 text-sm font-bold text-slate-700">
                <span>{changed.length} to change{toRemove.length > 0 ? `, ${toRemove.length} to remove` : ''}</span>
                <span>{net > 0 ? '+' : net < 0 ? '−' : ''}{money(Math.abs(net))}</span>
              </div>
            </div>
            {toRemove.length > 0 && (
              <div className="mb-4">
                <label className="block text-xs font-medium text-slate-600 mb-1">Your password (needed to remove salaries) <span className="text-rose-500">*</span></label>
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className={inputCls} />
              </div>
            )}
            <div className="mb-5">
              <label className="block text-xs font-medium text-slate-600 mb-1">Reason <span className="text-rose-500">*</span></label>
              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Wrong rate applied" className={inputCls} />
            </div>
          </>
        )}

        <div className="flex gap-3">
          <button type="button" onClick={onClose} disabled={busy}
            className="flex-1 rounded-xl border border-slate-200 bg-slate-100 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-200">
            Cancel
          </button>
          <button type="button" onClick={submit} disabled={!canSubmit}
            className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-50">
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} Save corrections
          </button>
        </div>
      </div>
    </div>
  );
};

export default SalaryCorrectModal;
