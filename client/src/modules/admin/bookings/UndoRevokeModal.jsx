// Puts a wrongly revoked day back. Rules: backend/services/undoRevoke.js.
import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { formatRs } from './dayDisplay';
import { BTN_PLAIN, BTN_PRIMARY, fmtDay } from './closedBookingUi';
import ModalShell, { ErrorNote, ReasonField } from './ModalShell';

/** target: { dateISO, shift_slot_id, shiftLabel, pays: [{ name, amount }], invoices: [{ amount }], part } */
export default function UndoRevokeModal({ bookingId, target, onClose, onDone }) {
  const both = target.pays.length > 0 && target.invoices.length > 0;
  const [part, setPart] = useState(both ? 'BOTH' : target.pays.length ? 'PAY' : 'INVOICE');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true); setError('');
    try {
      const res = await apiClient.undoRevokedDay(bookingId, { service_date: target.dateISO, shift_slot_id: target.shift_slot_id || null, part, reason: reason.trim() });
      onDone(res.message);
    } catch (e) { setError(e.message || 'Failed to undo the revoke'); setBusy(false); }
  };

  const charge = target.invoices.reduce((s, i) => s + Number(i.amount || 0), 0);
  return (
    <ModalShell title="Undo revoke" subtitle={[fmtDay(target.dateISO), target.shiftLabel].filter(Boolean).join(' · ')} onClose={onClose} busy={busy} width="max-w-[480px]"
      footer={<>
        <button type="button" onClick={onClose} disabled={busy} className={BTN_PLAIN}>Cancel</button>
        <button type="button" onClick={submit} disabled={busy || !reason.trim()} className={BTN_PRIMARY}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}Undo revoke</button>
      </>}>
      {both && (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-500">Put back</legend>
          {[['BOTH', 'Staff pay and client invoice'], ['PAY', 'Staff pay only'], ['INVOICE', 'Client invoice only']].map(([value, label]) => (
            <label key={value} className="flex items-center gap-2"><input type="radio" name="undo-part" checked={part === value} onChange={() => setPart(value)} />{label}</label>
          ))}
        </fieldset>
      )}
      <ul className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-slate-700">
        {part !== 'INVOICE' && target.pays.map((p, i) => <li key={i}>{p.name} is paid {formatRs(p.amount)} again.</li>)}
        {part !== 'PAY' && <li>The client is invoiced {formatRs(charge)} again. Money refunded to their wallet is taken back.</li>}
      </ul>
      <ReasonField value={reason} onChange={setReason} placeholder="e.g. The staff member did work this day" />
      <ErrorNote>{error}</ErrorNote>
    </ModalShell>
  );
}
