// Reopens a booking that was completed or terminated by mistake. It comes back paused, so nothing is
// billed until it is resumed with staff. Rules: backend/services/bookingReopen.js.
import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { formatRs } from './dayDisplay';
import { BTN_PLAIN, BTN_PRIMARY, fmtDay } from './closedBookingUi';
import ModalShell, { Blocks, ErrorNote, ReasonField } from './ModalShell';

const SETTLEMENT = {
  BANK_REFUND: (amount) => `${amount} was refunded to the client.`,
  NO_REFUND: (amount) => `${amount} was kept by the company as income.`,
  WALLET_DEPOSIT: (amount) => `${amount} was left in the client's wallet.`,
};

export default function ReopenBookingModal({ bookingId, onClose, onDone }) {
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    apiClient.previewReopenBooking(bookingId)
      .then((r) => { if (alive) setPreview(r.data); })
      .catch((e) => { if (alive) setError(e.message || 'Failed to check the booking'); });
    return () => { alive = false; };
  }, [bookingId]);

  const submit = async () => {
    setBusy(true); setError('');
    try {
      const res = await apiClient.reopenBooking(bookingId, { reason: reason.trim(), expected_status: preview.booking.status });
      onDone(res.message);
    } catch (e) { setError(e.message || 'Failed to reopen the booking'); setBusy(false); }
  };

  return (
    <ModalShell title="Reopen booking" subtitle={preview?.booking.booking_code} onClose={onClose} busy={busy} width="max-w-[520px]"
      footer={<>
        <button type="button" onClick={onClose} disabled={busy} className={BTN_PLAIN}>Cancel</button>
        <button type="button" onClick={submit} disabled={busy || !preview?.ok || !reason.trim()} className={BTN_PRIMARY}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}Reopen booking</button>
      </>}>
      {!preview && !error && <div className="flex items-center gap-2 text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Checking…</div>}
      <Blocks items={preview?.blocks} title="This booking can't be reopened" />
      {preview?.ok && (
        <>
          <ul className="list-disc space-y-1 pl-5 text-slate-700">
            <li>It comes back <strong>paused</strong> from {fmtDay(preview.paused_from)}.</li>
            <li>Nothing is paid or invoiced until you press <strong>Resume Booking</strong> and choose staff.</li>
            <li>When you resume from a past date, you decide each of those days yourself.</li>
          </ul>
          {preview.settlements.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-amber-900">
              <div className="mb-1 font-semibold">Money settled at closing stays as it is</div>
              <ul className="space-y-0.5 text-[13px]">
                {preview.settlements.map((s, i) => <li key={i}>{(SETTLEMENT[s.action] || SETTLEMENT.WALLET_DEPOSIT)(formatRs(s.amount))}</li>)}
              </ul>
            </div>
          )}
          <ReasonField value={reason} onChange={setReason} placeholder="e.g. Closed by mistake, the client is continuing" />
        </>
      )}
      <ErrorNote>{error}</ErrorNote>
    </ModalShell>
  );
}
