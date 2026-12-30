import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Check, X, CheckCircle2, Loader2 } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import Popup from '../../../components/common/Popup';
import apiClient from '../../../api/api';
import PaymentsToCheck from './PaymentsToCheck';
import { money, day } from './format';

// Transport charges the system will not put on a client's account by itself
// (backend/services/billingApprovals.js). Approve invoices it; Reject means it is never charged.

const KIND_LABEL = {
  SECOND_TRANSPORT: 'Second transport charge',
  UNBILLED_AT_CLOSE: 'Booking closed, transport not charged',
  QUOTED_NOT_USED: 'Quoted, then left off the booking',
};

const explain = (r) => {
  if (r.kind === 'SECOND_TRANSPORT') {
    return r.earlier_invoice_code
      ? `Transport was already charged on ${r.earlier_invoice_code} (${money(r.earlier_amount)}, ${day(r.earlier_at)}). Approve only if there was a second trip.`
      : 'Transport was already charged for this care. Approve only if there was a second trip.';
  }
  if (r.kind === 'UNBILLED_AT_CLOSE') return 'The booking has closed and this quoted transport was never charged. Approve if the trip happened.';
  return `Transport was quoted on ${r.service_estimate || r.product_estimate}, but the client was then booked without it. Approve if the trip happened.`;
};

export default function BillingApprovalsPage() {
  const [tab, setTab] = useState('PENDING');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState(null); // { row, action }
  const [busyId, setBusyId] = useState('');

  const request = useRef(0);

  // The tabs hold different kinds of rows, so a tab never shows another tab's.
  const openTab = (id) => {
    if (id === tab) return;
    setTab(id);
    setRows([]);
    setLoading(true);
    setError('');
  };

  const load = useCallback(async () => {
    const mine = ++request.current;
    try {
      const res = tab === 'PAYMENTS' ? await apiClient.getPaymentsToCheck() : await apiClient.getBillingApprovals(tab);
      if (mine === request.current) setRows(res.data || []);
    } catch (err) {
      if (mine === request.current) setError(err.message || 'Failed to load the list');
    } finally {
      if (mine === request.current) setLoading(false);
    }
  }, [tab]);

  useEffect(() => { load(); }, [load]);

  const decide = async () => {
    const { row, action } = confirm;
    setConfirm(null);
    setBusyId(row.approval_id);
    setError('');
    setNotice('');
    try {
      const res = await apiClient.decideBillingApproval(row.approval_id, action);
      if (action === 'approve') {
        const paid = Number(res.data?.paid_from_wallet) || 0;
        setNotice(`Invoice ${res.data?.invoice_code} created for ${row.client_name}. ${paid > 0 ? `${money(paid)} was paid from the wallet.` : 'It is not paid yet.'}`);
      } else {
        setNotice(`Rejected. ${row.client_name} will not be charged.`);
      }
      window.dispatchEvent(new Event('billing-approvals:changed'));
    } catch (err) {
      setError(err.message || 'Something went wrong');
    } finally {
      setBusyId('');
      load();
    }
  };

  const resolvePayment = async (row, bookingId) => {
    setBusyId(row.record_id);
    setError('');
    setNotice('');
    try {
      const res = await apiClient.resolvePaymentToCheck(row.record_id, bookingId);
      const code = row.bookings.find((b) => b.booking_id === bookingId)?.booking_code;
      const settled = Number(res.data?.settled) || 0;
      setNotice(bookingId
        ? `${money(row.amount)} from ${row.client_name} is now on ${code}.${settled > 0 ? ` ${money(settled)} of it paid what was owed.` : ''}`
        : `${money(row.amount)} stays in ${row.client_name}'s wallet.`);
      window.dispatchEvent(new Event('billing-approvals:changed'));
    } catch (err) {
      setError(err.message || 'Something went wrong');
    } finally {
      setBusyId('');
      load();
    }
  };

  const approving = confirm?.action === 'approve';

  return (
    <AdminLayout title="Charges to Approve" subtitle="Transport charges and payments the system would not decide by itself.">
      <div className="mb-4 flex gap-1 border-b border-slate-200">
        {[['PENDING', 'Charges'], ['PAYMENTS', 'Payments to check'], ['DECIDED', 'Decided charges']].map(([id, label]) => (
          <button key={id} type="button" onClick={() => openTab(id)}
            className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${tab === id ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
            {label}
          </button>
        ))}
      </div>

      {error && <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">{error}</div>}
      {notice && <div role="status" className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">{notice}</div>}

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div>
      ) : tab === 'PAYMENTS' ? (
        <PaymentsToCheck rows={rows} busyId={busyId} onResolve={resolvePayment} />
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white py-14 text-center">
          <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-500" />
          <p className="mt-2 text-sm text-slate-500">{tab === 'PENDING' ? 'No charges are waiting.' : 'Nothing has been decided yet.'}</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => (
            <li key={r.approval_id} className="rounded-xl border border-slate-200 bg-white p-4 sm:flex sm:items-start sm:justify-between sm:gap-6">
              <div className="min-w-0 space-y-1.5">
                <p className="text-xs font-semibold text-amber-700">{KIND_LABEL[r.kind]}</p>
                <p className="text-sm font-semibold text-slate-900">
                  {r.client_id ? <Link className="hover:underline" to={`/admin/users/${r.client_id}/detail`}>{r.client_name}</Link> : r.client_name}
                  <span className="font-normal text-slate-500">{r.client_code ? ` · ${r.client_code}` : ''}{r.patient_name ? ` · for ${r.patient_name}` : ''}</span>
                </p>
                <p className="text-sm text-slate-600">{explain(r)}</p>
                <p className="text-xs text-slate-500">
                  {r.booking_id && <Link className="text-blue-600 hover:underline" to={`/admin/bookings/${r.booking_id}/detail`}>{r.booking_code}</Link>}
                  {r.booking_id && ' · '}
                  {r.service_estimate || r.product_estimate} · quoted {day(r.quoted_at)}{r.quoted_by_name ? ` by ${r.quoted_by_name}` : ''}
                </p>
                {r.status !== 'PENDING' && (
                  <p className="text-xs text-slate-500">
                    {r.status === 'APPROVED' ? `Approved${r.billed_invoice_code ? `, invoiced as ${r.billed_invoice_code}` : ''}` : 'Rejected'}
                    {r.decided_by_name ? ` by ${r.decided_by_name}` : ''} on {day(r.decided_at)}
                  </p>
                )}
              </div>
              <div className="mt-3 flex shrink-0 items-center gap-3 sm:mt-0 sm:flex-col sm:items-end">
                <p className="text-lg font-semibold tabular-nums text-slate-900">{money(r.amount)}</p>
                {r.status === 'PENDING' && (
                  <div className="flex gap-2">
                    <button type="button" disabled={busyId === r.approval_id} onClick={() => setConfirm({ row: r, action: 'reject' })}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                      <X className="h-4 w-4" /> Reject
                    </button>
                    <button type="button" disabled={busyId === r.approval_id} onClick={() => setConfirm({ row: r, action: 'approve' })}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50">
                      <Check className="h-4 w-4" /> Approve
                    </button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Popup
        isOpen={Boolean(confirm)}
        onClose={() => setConfirm(null)}
        variant="warning"
        title={approving ? `Charge ${confirm?.row.client_name} ${money(confirm?.row.amount)}?` : 'Reject this charge?'}
        message={approving
          ? `An invoice is created${confirm?.row.booking_code ? ` on booking ${confirm.row.booking_code}` : ''} now, and paid from the client's wallet if there is money free for it.`
          : `${confirm?.row.client_name} will never be charged for this transport. This can't be undone.`}
        primaryAction={{ label: approving ? 'Approve and invoice' : 'Reject charge', onClick: decide }}
        secondaryAction={{ label: 'Cancel', onClick: () => setConfirm(null) }}
      />
    </AdminLayout>
  );
}
