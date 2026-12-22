import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Ban, CheckCircle2, Loader2, X } from 'lucide-react';
import apiClient from '../../../api/api';

// Voids one of the client's registration fees (permission CLIENT_VOID_REG_FEE, checked at the call
// site and on the server). The preview is the real void run and rolled back, so what is listed here
// is what will happen. Rules: backend/services/registrationFeeVoid.js

const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
const fmt = (v) => money.format(Number(v || 0));
const fmtDate = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
};
const STATE = {
  PAID: { label: 'Paid', cls: 'bg-emerald-50 text-emerald-700' },
  WAIVED: { label: 'Waived', cls: 'bg-gray-100 text-gray-600' },
  EXPIRED: { label: 'Expired', cls: 'bg-rose-50 text-rose-700' },
  OPEN: { label: 'Unpaid', cls: 'bg-amber-50 text-amber-700' },
};
const STATUS_LABEL = { PENDING: 'Pending', INVOICED: 'Invoiced', RECEIPT_UPLOADED: 'Receipt uploaded', PAID: 'Paid', WAIVED: 'Waived', EXPIRED: 'Expired' };
const METHODS = [['BANK_TRANSFER', 'Bank transfer'], ['CASH', 'Cash'], ['CHEQUE', 'Cheque']];
const fieldCls = 'w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100';
const labelCls = 'mb-1 block text-xs font-semibold text-gray-600';

export default function VoidRegFeeModal({ clientId, clientName, invoiceCode = null, onClose, onDone }) {
  const [fees, setFees] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [feeKey, setFeeKey] = useState('');
  // 'FEE' = the whole fee, otherwise the id of one duplicate invoice to void on its own.
  const [scope, setScope] = useState('FEE');
  const [action, setAction] = useState('');
  const [method, setMethod] = useState('BANK_TRANSFER');
  const [bankId, setBankId] = useState('');
  const [reference, setReference] = useState('');
  const [banks, setBanks] = useState([]);
  const [reason, setReason] = useState('');
  // The last preview answer and the choices it was worked out for; anything else is still loading.
  const [answer, setAnswer] = useState({ payload: null, data: null, error: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    let cancelled = false;
    apiClient.getVoidableRegFees(clientId)
      .then((res) => {
        if (cancelled) return;
        const list = res?.data || [];
        setFees(list);
        // Opened from an invoice row: start on the fee that invoice belongs to.
        const own = invoiceCode && list.find((f) => f.invoice_codes.includes(invoiceCode));
        if (list.length) setFeeKey((own || list[0]).key);
        // Opened from one of several invoices of a fee: start on voiding just that one.
        const dup = own && own.invoices.length > 1 && own.invoices.find((i) => i.invoice_code === invoiceCode);
        if (dup) setScope(dup.invoice_id);
      })
      .catch((e) => { if (!cancelled) setLoadError(e?.message || 'Could not load the registration fees.'); });
    apiClient.getBankAccounts()
      .then((res) => { if (!cancelled) setBanks((res?.data || []).filter((a) => a.is_active && !a.is_petty_cash)); })
      .catch(() => {});
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId]);

  const fee = useMemo(() => (fees || []).find((f) => f.key === feeKey) || null, [fees, feeKey]);
  const invoiceOnly = scope !== 'FEE' && !!fee?.invoices.some((i) => i.invoice_id === scope);
  const needsMoney = !!fee && !invoiceOnly && fee.paid_cash > 0;
  const refundReady = action !== 'REFUND' || method === 'CASH' || !!bankId;
  const ready = !!fee && (!needsMoney || (!!action && refundReady));

  const payload = useMemo(() => (fee && invoiceOnly ? { scope: 'INVOICE', invoice_id: scope } : fee ? {
    fee_key: fee.key,
    fingerprint: fee.fingerprint,
    money_action: needsMoney ? action : null,
    refund: needsMoney && action === 'REFUND' ? { payment_method: method, bank_account_id: method === 'CASH' ? null : bankId } : undefined,
  } : null), [fee, invoiceOnly, scope, needsMoney, action, method, bankId]);

  useEffect(() => {
    const mine = ++seq.current;
    if (!ready || !payload) return;
    apiClient.previewVoidRegFee(clientId, payload)
      .then((res) => { if (seq.current === mine) setAnswer({ payload, data: res?.data || null, error: '' }); })
      .catch((e) => { if (seq.current === mine) setAnswer({ payload, data: null, error: e?.message || 'Could not work out the changes.' }); });
  }, [clientId, payload, ready]);
  const answered = ready && answer.payload === payload;
  const preview = { loading: ready && !answered, data: answered ? answer.data : null, error: answered ? answer.error : '' };

  const pickFee = (key) => { setFeeKey(key); setScope('FEE'); setAction(''); setError(''); };

  const submit = async () => {
    if (reason.trim().length < 5) { setError('Enter a reason (at least 5 characters).'); return; }
    try {
      setBusy(true);
      setError('');
      await apiClient.voidRegFee(clientId, {
        ...payload,
        refund: payload.refund ? { ...payload.refund, reference: reference.trim() } : undefined,
        reason: reason.trim(),
      });
      await onDone();
    } catch (e) {
      setError(e?.message || 'Failed to void the registration fee.');
      setBusy(false);
    }
  };

  const options = fee ? [
    { id: 'WALLET', label: 'Move to wallet', help: 'The client keeps the money as wallet credit.' },
    { id: 'REFUND', label: 'Refunded to client', help: 'Records the money going back to the client.' },
    {
      id: 'NEVER_RECEIVED', label: 'Never received',
      help: fee.can_be_never_received
        ? `The payment was entered by mistake. It is removed${fee.receipts.length ? ` and receipt ${fee.receipts.join(', ')} is voided` : ''}.`
        : (fee.never_received_note || 'Not available for this payment.'),
      disabled: !fee.can_be_never_received,
    },
  ] : [];
  const close = () => { if (!busy) onClose(); };
  const p = preview.data;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/30" onClick={close} />
      <div role="dialog" aria-modal="true" aria-label="Void registration fee" className="relative flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Void registration fee</h2>
            <p className="text-xs text-slate-500">{clientName}</p>
          </div>
          <button type="button" onClick={close} aria-label="Close" className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"><X className="h-4 w-4" /></button>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {loadError && <p className="text-sm text-red-600">{loadError}</p>}
          {!fees && !loadError && <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
          {fees && fees.length === 0 && <p className="text-sm text-gray-600">This client has no registration fee to void.</p>}

          {fees && fees.length > 0 && (
            <>
              <div>
                <span className={labelCls}>{fees.length > 1 ? 'Which fee?' : 'Fee'}</span>
                <div className="space-y-2">
                  {fees.map((f) => {
                    const st = STATE[f.state] || STATE.PAID;
                    return (
                      <label key={f.key} className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 ${feeKey === f.key ? 'border-blue-400 bg-blue-50/40' : 'border-gray-200'}`}>
                        {fees.length > 1 && <input type="radio" name="void-fee" className="mt-1" checked={feeKey === f.key} disabled={busy} onChange={() => pickFee(f.key)} />}
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-gray-900">{fmt(f.amount)}</span>
                            <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${st.cls}`}>{st.label}</span>
                          </span>
                          <span className="block text-xs text-gray-500">
                            {f.period_start ? `Covers ${fmtDate(f.period_start)} – ${f.period_end ? fmtDate(f.period_end) : 'no end date'}` : 'Invoiced, not paid yet'}
                          </span>
                          {f.invoice_codes.length > 0 && <span className="block break-words font-mono text-[11px] text-gray-400">{f.invoice_codes.join(', ')}</span>}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {fee && fee.invoices.length > 1 && (
                <div>
                  <span className={labelCls}>This fee has {fee.invoices.length} invoices. What do you want to void?</span>
                  <div className="space-y-2">
                    {fee.invoices.map((i) => (
                      <label key={i.invoice_id} className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 ${scope === i.invoice_id ? 'border-blue-400 bg-blue-50/40' : 'border-gray-200'}`}>
                        <input type="radio" name="void-scope" className="mt-1" checked={scope === i.invoice_id} disabled={busy} onChange={() => { setScope(i.invoice_id); setAction(''); setError(''); }} />
                        <span>
                          <span className="block font-mono text-xs font-semibold text-gray-800">Only {i.invoice_code}</span>
                          <span className="block text-xs text-gray-500">The duplicate document is voided. The fee, its payment and the client’s status stay.</span>
                        </span>
                      </label>
                    ))}
                    <label className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 ${scope === 'FEE' ? 'border-blue-400 bg-blue-50/40' : 'border-gray-200'}`}>
                      <input type="radio" name="void-scope" className="mt-1" checked={scope === 'FEE'} disabled={busy} onChange={() => { setScope('FEE'); setAction(''); setError(''); }} />
                      <span>
                        <span className="block text-sm font-semibold text-gray-800">The whole fee</span>
                        <span className="block text-xs text-gray-500">All its invoices, and you decide what happens to the money.</span>
                      </span>
                    </label>
                  </div>
                </div>
              )}

              {needsMoney && (
                <div>
                  <span className={labelCls}>What happens to the {fmt(fee.paid_cash)} the client paid?</span>
                  <div className="space-y-2">
                    {options.map((o) => (
                      <label key={o.id} className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 ${o.disabled ? 'cursor-not-allowed border-gray-200 opacity-60' : action === o.id ? 'cursor-pointer border-blue-400 bg-blue-50/40' : 'cursor-pointer border-gray-200'}`}>
                        <input type="radio" name="void-money" className="mt-1" checked={action === o.id} disabled={o.disabled || busy} onChange={() => { setAction(o.id); setError(''); }} />
                        <span>
                          <span className="block text-sm font-semibold text-gray-800">{o.label}</span>
                          <span className="block text-xs text-gray-500">{o.help}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {fee && fee.paid_wallet > 0 && (
                <p className="text-xs text-gray-600">{fmt(fee.paid_wallet)} of this fee was paid from the client’s wallet. It goes back to the wallet.</p>
              )}

              {needsMoney && action === 'REFUND' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className={labelCls} htmlFor="void-method">Paid back by</label>
                    <select id="void-method" value={method} disabled={busy} onChange={(e) => setMethod(e.target.value)} className={fieldCls}>
                      {METHODS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                  </div>
                  {method === 'CASH' ? (
                    <p className="self-end pb-2 text-xs text-gray-500">Paid from the open cash register.</p>
                  ) : (
                    <div>
                      <label className={labelCls} htmlFor="void-bank">From bank account</label>
                      <select id="void-bank" value={bankId} disabled={busy} onChange={(e) => setBankId(e.target.value)} className={fieldCls}>
                        <option value="">Select account</option>
                        {banks.map((a) => <option key={a.account_id} value={a.account_id}>{a.account_nickname} · {a.bank_name}</option>)}
                      </select>
                    </div>
                  )}
                  <div className="sm:col-span-2">
                    <label className={labelCls} htmlFor="void-ref">Refund reference (optional)</label>
                    <input id="void-ref" value={reference} disabled={busy} onChange={(e) => setReference(e.target.value)} className={fieldCls} />
                  </div>
                </div>
              )}

              {preview.loading && <p className="flex items-center gap-2 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Working out what changes…</p>}
              {preview.error && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{preview.error}</p>}
              {p && (
                <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-3">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-gray-900">
                    {STATUS_LABEL[p.previous_status] || p.previous_status} <ArrowRight className="h-3.5 w-3.5 text-gray-400" /> {STATUS_LABEL[p.new_status] || p.new_status}
                    {Math.abs(p.wallet_after - p.wallet_before) > 0.005 && (
                      <span className="text-xs font-normal text-gray-500">Wallet {fmt(p.wallet_before)} → {fmt(p.wallet_after)}</span>
                    )}
                  </p>
                  <ul className="space-y-1">
                    {p.effects.filter((e) => !e.startsWith('Registration status')).map((e) => (
                      <li key={e} className="flex items-start gap-1.5 text-xs text-gray-600"><CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-gray-400" />{e}</li>
                    ))}
                  </ul>
                  {p.warnings.map((w) => (
                    <p key={w} className="flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{w}</p>
                  ))}
                </div>
              )}

              <div>
                <label className={labelCls} htmlFor="void-reason">Reason</label>
                <textarea id="void-reason" rows={2} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} placeholder="Why is this fee being voided?" className={fieldCls} />
              </div>
            </>
          )}
          {error && <p className="text-xs text-red-600">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <button type="button" onClick={close} disabled={busy} className="rounded-md border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-60">Cancel</button>
          <button
            type="button" onClick={submit} disabled={busy || !p || reason.trim().length < 5}
            className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Ban className="h-4 w-4" />} {invoiceOnly ? 'Void invoice' : 'Void fee'}
          </button>
        </div>
      </div>
    </div>
  );
}
