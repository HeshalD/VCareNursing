/* eslint-disable react-refresh/only-export-components -- shared helpers, hooks and small components for the quotation screens live together on purpose */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';

// ─────────────────────────────────────────────────────────────────────────────
// Shared view-model + UI for the Quotations list, its quick-view slide-over,
// the details page and the payment modal. Everything that decides a number, a
// status or a pill lives here so the screens cannot disagree.
// ─────────────────────────────────────────────────────────────────────────────

const EPS = 0.01;

export const money = (value) =>
  `LKR ${(parseFloat(value) || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 05 Dec 2026
export const fmtDate = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};
export const fmtDateTime = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${fmtDate(d)}, ${hh}:${mm}`;
};

// Payer name as typed on the request doesn't carry the client's honorific; it lives on
// client_profiles, so it is prefixed for display only when not already typed with one.
export const withHonorific = (honorific, name) => {
  if (!name) return name;
  if (!honorific) return name;
  if (name.trim().toLowerCase().startsWith(honorific.trim().toLowerCase())) return name;
  return `${honorific} ${name}`;
};

// ── Pills ────────────────────────────────────────────────────────────────────
const PILL_TONES = {
  ok: 'bg-emerald-50 text-emerald-700',
  bad: 'bg-red-50 text-red-700',
  warn: 'bg-amber-50 text-amber-700',
  mute: 'bg-slate-100 text-slate-600',
  info: 'bg-blue-50 text-blue-700',
  vio: 'bg-violet-50 text-violet-700',
};

export const Pill = ({ tone = 'mute', small = false, className = '', children }) => (
  <span
    className={`inline-flex items-center whitespace-nowrap rounded-full font-semibold ${small ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-0.5 text-xs'} ${PILL_TONES[tone] || PILL_TONES.mute} ${className}`}
  >
    {children}
  </span>
);

export const PAYMENT_STATUS_META = {
  FULL: { label: 'Fully paid', tone: 'ok', bar: 'bg-emerald-500' },
  PART: { label: 'Partially paid', tone: 'warn', bar: 'bg-amber-500' },
  UNPAID: { label: 'Unpaid', tone: 'mute', bar: 'bg-slate-300' },
  OVER: { label: 'Overpaid', tone: 'bad', bar: 'bg-red-500' },
};
export const QUOTE_STATUS_META = {
  SENT: { label: 'Sent', tone: 'info' },
  ACCEPTED: { label: 'Accepted', tone: 'ok' },
  REJECTED: { label: 'Rejected', tone: 'bad' },
};
export const PAYMENT_RECORD_META = {
  VERIFIED: { label: 'Verified', tone: 'ok' },
  PENDING: { label: 'Pending', tone: 'warn' },
  REJECTED: { label: 'Rejected', tone: 'bad' },
};

// ── Totals / status ──────────────────────────────────────────────────────────
// OVER if paid > total + 0.01; UNPAID if paid <= 0.01; FULL if |paid - total| <= 0.01; else PART.
export const getPaymentStatus = (total, paid) => {
  const t = parseFloat(total) || 0;
  const p = parseFloat(paid) || 0;
  if (p > t + EPS) return 'OVER';
  if (p <= EPS) return 'UNPAID';
  if (Math.abs(p - t) <= EPS) return 'FULL';
  return 'PART';
};

// Registration fee is the first bucket a payment against the SERVICE quote fills, so its
// basis is the service-only paid amount, not the combined service + product figure.
export const getRegFeeInfo = (servicePaid, regFeeAmount) => {
  const amount = parseFloat(regFeeAmount) || 0;
  if (amount <= 0) return null;
  const paid = parseFloat(servicePaid) || 0;
  return {
    amount,
    allocated: Math.min(paid, amount),
    remaining: Math.max(amount - paid, 0),
    settled: paid >= amount - EPS,
  };
};

export const BUCKET_STYLES = {
  reg_fee: { solid: '#8b5cf6', light: '#ede9fe', label: 'Registration fee' },
  service: { solid: '#3b82f6', light: '#dbeafe', label: 'Service charges' },
  products: { solid: '#f59e0b', light: '#fef3c7', label: 'Products & rentals' },
};

// One place that turns raw numbers into everything a screen shows.
//   serviceTotal / servicePaid  — the SERVICE quote (servicePaid = verified payments, incl. wallet)
//   productTotal / productPaid  — the companion PRODUCT quote (deposits included)
//   regFeeAmount                — the registration-fee line inside serviceTotal, if any
export const computeQuoteVM = ({ serviceTotal, servicePaid, productTotal, productPaid, regFeeAmount }) => {
  const sT = parseFloat(serviceTotal) || 0;
  const sP = parseFloat(servicePaid) || 0;
  const pT = parseFloat(productTotal) || 0;
  const pP = parseFloat(productPaid) || 0;
  const total = sT + pT;
  const paid = sP + pP;
  const status = getPaymentStatus(total, paid);
  const rem = Math.max(total - paid, 0);
  const over = status === 'OVER';
  const regFee = getRegFeeInfo(sP, regFeeAmount);

  const regAmt = regFee?.amount || 0;
  const svcOnly = Math.max(sT - regAmt, 0);
  const buckets = [];
  if (regAmt > 0) buckets.push({ key: 'reg_fee', label: BUCKET_STYLES.reg_fee.label, amount: regAmt, paid: Math.min(sP, regAmt) });
  if (svcOnly > 0) buckets.push({ key: 'service', label: BUCKET_STYLES.service.label, amount: svcOnly, paid: Math.min(Math.max(sP - regAmt, 0), svcOnly) });
  if (pT > 0) buckets.push({ key: 'products', label: BUCKET_STYLES.products.label, amount: pT, paid: Math.min(pP, pT) });

  return {
    serviceTotal: sT, servicePaid: sP, productTotal: pT, productPaid: pP,
    total, paid, rem, status, over,
    overBy: over ? paid - total : 0,
    pct: total > 0 ? Math.min(Math.round((paid / total) * 100), 100) : 0,
    regFee, buckets,
    canRecord: rem > EPS && !over,
  };
};

// Effective quotation status: any payment means it is accepted whatever the stored value says.
export const getQuoteStatusInfo = (storedStatus, paid) => {
  const hasPaid = (parseFloat(paid) || 0) > 0.005;
  const status = hasPaid ? 'ACCEPTED' : (storedStatus || 'SENT');
  return {
    status,
    hasPaid,
    canDecide: !hasPaid && !['ACCEPTED', 'REJECTED'].includes(storedStatus || 'SENT'),
    canReset: !hasPaid && storedStatus === 'REJECTED',
  };
};

// A rental item's billing cadence is appended to its description and its refundable deposit is
// its own line (mirrors backend quoteController.expandProductLineItemsForDisplay).
export const expandProductLineItems = (items) => {
  const out = [];
  for (const li of items || []) {
    if (li.rental_billing_type) {
      const billingLabel = li.rental_billing_type === 'RECURRING' ? 'Billed monthly' : 'One-time, fixed period';
      const unitLabel = li.unit_code ? ` — Unit ${li.unit_code}` : '';
      out.push({ ...li, description: `${li.description}${unitLabel} (${billingLabel})`, isProductItem: true });
      const depositAmt = parseFloat(li.deposit_amount) || 0;
      if (depositAmt > 0) {
        out.push({
          line_item_id: `${li.line_item_id}-deposit`,
          description: `Refundable deposit for ${li.description} (fully refundable on return)`,
          quantity: 1,
          unit_price: depositAmt,
          amount: depositAmt,
          isProductItem: true,
        });
      }
    } else {
      out.push({ ...li, isProductItem: true });
    }
  }
  return out;
};

// ── Payment rows ─────────────────────────────────────────────────────────────
const methodLabel = (m) => (m ? String(m).replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : '—');

export const mapPayment = (p) => {
  const meta = PAYMENT_RECORD_META[p.status] || { label: p.status || '—', tone: 'mute' };
  return {
    id: p.payment_id,
    amount: parseFloat(p.amount) || 0,
    status: p.status,
    label: meta.label,
    tone: meta.tone,
    meta: `${methodLabel(p.payment_method)} · ${fmtDate(p.payment_date)}`,
    reference: p.reference_number || '',
    cheque: p.cheque_number || '',
    slipUrl: p.slip_url || '',
    canAct: p.status === 'PENDING',
    raw: p,
  };
};

// ── Last sent (WhatsApp) — kept per browser, the API does not record it ──────
const lastSentKey = (quoteId) => `quote-last-sent:${quoteId}`;
export const getLastSent = (quoteId) => {
  try { return localStorage.getItem(lastSentKey(quoteId)) || ''; } catch { return ''; }
};
export const setLastSent = (quoteId) => {
  const now = new Date().toISOString();
  try { localStorage.setItem(lastSentKey(quoteId), now); } catch { /* storage unavailable */ }
  return now;
};

// ── Small UI atoms ───────────────────────────────────────────────────────────
export const btn = {
  base: 'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600',
  size: { md: 'h-9 px-3.5', sm: 'h-[30px] px-2.5 text-[13px]' },
  tone: {
    default: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
    primary: 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700',
    danger: 'border-red-600 bg-red-600 text-white hover:bg-red-700',
    success: 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700',
    ghost: 'border-transparent bg-transparent text-blue-700 hover:bg-blue-50',
    dangerGhost: 'border-slate-300 bg-white text-red-700 hover:bg-red-50',
  },
};
export const btnCls = (tone = 'default', size = 'md') => `${btn.base} ${btn.size[size]} ${btn.tone[tone]}`;

export const inputCls = 'h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 placeholder-slate-400 outline-none transition-colors focus:border-blue-500 focus:ring-2 focus:ring-blue-100 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400';
export const cardCls = 'rounded-xl border border-slate-200 bg-white';
export const capCls = 'text-xs font-bold uppercase tracking-wide text-slate-500';

export const Spinner = ({ className = 'h-3.5 w-3.5' }) => <Loader2 className={`animate-spin ${className}`} />;

export const Skeleton = ({ className = '' }) => <div className={`animate-pulse rounded-md bg-slate-200/70 ${className}`} />;

// Segmented progress: one segment per bucket (registration fee first).
export const BucketBar = ({ buckets, showLegend = true, compactLegend = false }) => {
  const total = buckets.reduce((s, b) => s + b.amount, 0);
  return (
    <div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
        {total > 0 && buckets.map((b) => {
          const st = BUCKET_STYLES[b.key];
          const paidPct = b.amount > 0 ? Math.min((b.paid / b.amount) * 100, 100) : 0;
          return (
            <div key={b.key} title={`${b.label}: ${money(b.paid)} of ${money(b.amount)}`} style={{ width: `${(b.amount / total) * 100}%`, background: st.light }} className="h-full border-r-2 border-white last:border-r-0">
              <div className="h-full transition-all" style={{ width: `${paidPct}%`, background: st.solid }} />
            </div>
          );
        })}
      </div>
      {showLegend && (
        <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1.5">
          {buckets.map((b) => (
            <span key={b.key} className="inline-flex items-center gap-1.5 text-xs text-slate-500">
              <span className="h-2 w-2 rounded-full" style={{ background: BUCKET_STYLES[b.key].solid }} />
              {b.label} <b className="tabular-nums text-slate-900">{money(b.paid)}</b>
              {!compactLegend && <> / <span className="tabular-nums">{money(b.amount)}</span></>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

export const MiniBar = ({ status, pct }) => (
  <div className="h-1.5 overflow-hidden rounded-full bg-slate-200">
    <div className={`h-full ${PAYMENT_STATUS_META[status]?.bar || 'bg-slate-300'}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
  </div>
);

// One payment, rendered the same on the quick view and the details page.
export const PaymentCard = ({ payment, busy, onVerify, onReject, onReceipt, showExtras = false }) => (
  <div className="border-t border-slate-100 py-3 first:border-t-0 first:pt-0">
    <div className="flex items-center justify-between gap-2">
      <b className="tabular-nums text-slate-900">{money(payment.amount)}</b>
      <Pill tone={payment.tone}>{payment.label}</Pill>
    </div>
    <p className="mt-0.5 text-xs text-slate-500">{payment.meta}</p>
    {payment.reference && <p className="text-xs text-slate-500">Ref: {payment.reference}</p>}
    {payment.cheque && <p className="text-xs text-slate-500">Cheque: {payment.cheque}</p>}
    <div className="mt-2 flex flex-wrap gap-1.5">
      {payment.canAct && (
        <>
          <button type="button" disabled={busy} onClick={() => onVerify(payment)} className={btnCls('success', 'sm')}>
            {busy && <Spinner className="h-3 w-3" />} Verify
          </button>
          <button type="button" disabled={busy} onClick={() => onReject(payment)} className={btnCls('dangerGhost', 'sm')}>Reject…</button>
        </>
      )}
      {showExtras && payment.slipUrl && (
        <a href={payment.slipUrl} target="_blank" rel="noreferrer" className={btnCls('ghost', 'sm')}>View slip</a>
      )}
      {showExtras && onReceipt && (
        <button type="button" onClick={() => onReceipt(payment)} className={btnCls('ghost', 'sm')}>Send receipt</button>
      )}
    </div>
  </div>
);

// ── Dialogs ──────────────────────────────────────────────────────────────────
export const DialogShell = ({ onClose, width = 'max-w-md', children }) => {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto bg-slate-900/45 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div role="dialog" aria-modal="true" className={`w-full ${width} rounded-xl border border-slate-200 bg-white p-5 shadow-2xl`}>{children}</div>
    </div>
  );
};

// onDismiss (Escape / backdrop) defaults to onCancel; pass it when "cancel" is itself a real choice.
export const ConfirmDialog = ({ title, body, okLabel = 'Confirm', cancelLabel = 'Cancel', tone = 'primary', busy = false, onOk, onCancel, onDismiss, children }) => (
  <DialogShell onClose={busy ? undefined : (onDismiss || onCancel)}>
    <h3 className="text-base font-semibold text-slate-900">{title}</h3>
    {body && <div className="mt-2 text-sm leading-relaxed text-slate-600">{body}</div>}
    {children}
    <div className="mt-5 flex justify-end gap-2.5">
      <button type="button" className={btnCls('default')} onClick={onCancel} disabled={busy}>{cancelLabel}</button>
      <button type="button" className={btnCls(tone)} onClick={onOk} disabled={busy}>{busy && <Spinner />} {okLabel}</button>
    </div>
  </DialogShell>
);

export const RejectDialog = ({ what, busy, onOk, onCancel }) => {
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const missing = tried && !reason.trim();
  return (
    <DialogShell onClose={busy ? undefined : onCancel}>
      <h3 className="text-base font-semibold text-slate-900">Reject this payment?</h3>
      <p className="mt-1 text-sm text-slate-500">{what}</p>
      <div className="mt-4">
        <label htmlFor="reject-reason" className="mb-1 block text-xs font-semibold text-slate-600">Reason *</label>
        <input
          id="reject-reason"
          autoFocus
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Slip does not match the amount"
          className={`${inputCls} ${missing ? 'border-red-500' : ''}`}
        />
        {missing && <p className="mt-1 text-xs text-red-700">A reason is required so the team knows why.</p>}
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button type="button" className={btnCls('default')} onClick={onCancel} disabled={busy}>Cancel</button>
        <button
          type="button"
          className={btnCls('danger')}
          disabled={busy}
          onClick={() => { setTried(true); if (reason.trim()) onOk(reason.trim()); }}
        >
          {busy && <Spinner />} Reject payment
        </button>
      </div>
    </DialogShell>
  );
};

// ── Toast ────────────────────────────────────────────────────────────────────
export const useToast = () => {
  const [message, setMessage] = useState('');
  const timer = useRef(null);
  const show = useCallback((msg) => {
    setMessage(msg);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(''), 3500);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  const node = message ? (
    <div role="status" className="fixed left-1/2 top-5 z-[90] -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm text-slate-50 shadow-lg">{message}</div>
  ) : null;
  return [show, node];
};

export const ErrorBanner = ({ message, onDismiss }) =>
  message ? (
    <div role="alert" className="flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
      <span>{message}</span>
      {onDismiss && <button type="button" onClick={onDismiss} className="text-xs font-semibold underline">Dismiss</button>}
    </div>
  ) : null;

// ── Quote actions shared by the list quick view and the details page ────────
// Verify / reject / quote status / PDF / WhatsApp all go through here, so both screens behave
// identically: confirm dialogs (no window.prompt, no silent actions), toast on success, error
// banner (via onError) that the page clears on its next success.
//   onChanged(quoteId) — refetch whatever the page shows after a change.
//   onNotify(msg) / onError(msg) — page hooks for toast / banner.
export const useQuoteActions = ({ onChanged, onNotify, onError }) => {
  const [dlg, setDlg] = useState(null); // { kind, quote, payment?, status? }
  const [busyKey, setBusyKey] = useState('');
  const [pdfBusy, setPdfBusy] = useState('');
  const [sendBusy, setSendBusy] = useState('');
  const [lastSentTick, setLastSentTick] = useState(0);

  const close = () => setDlg(null);

  const run = async (key, fn, successMsg, quoteId) => {
    setBusyKey(key);
    try {
      await fn();
      onError('');
      onNotify(successMsg);
      setDlg(null);
      await onChanged(quoteId);
    } catch (err) {
      setDlg(null);
      onError(err?.message || 'That did not work. Please try again.');
    } finally {
      setBusyKey('');
    }
  };

  const confirmVerify = () => run(
    `pay:${dlg.payment.id}`,
    () => apiClient.verifyQuotePayment(dlg.payment.id, 'Verified from admin quotations page'),
    'Payment verified.',
    dlg.quote.quote_id,
  );
  const confirmReject = (reason) => run(
    `pay:${dlg.payment.id}`,
    () => apiClient.rejectQuotePayment(dlg.payment.id, reason),
    'Payment rejected.',
    dlg.quote.quote_id,
  );
  const confirmStatus = () => run(
    `status:${dlg.quote.quote_id}`,
    () => apiClient.updateQuoteStatus(dlg.quote.quote_id, dlg.status),
    dlg.status === 'ACCEPTED' ? 'Quotation marked as accepted.' : dlg.status === 'REJECTED' ? 'Quotation marked as rejected.' : 'Quotation reset to pending.',
    dlg.quote.quote_id,
  );

  const sendWhatsApp = async () => {
    const q = dlg.quote;
    setSendBusy(q.quote_id);
    try {
      await apiClient.sendQuotePDF(q.quote_id, q.product_quote_id);
      setLastSent(q.quote_id);
      setLastSentTick((n) => n + 1);
      onError('');
      onNotify('Quotation sent on WhatsApp.');
    } catch (err) {
      onError(err?.message || 'Failed to send the quotation.');
    } finally {
      setSendBusy('');
      setDlg(null);
    }
  };

  const downloadPdf = async (q) => {
    setPdfBusy(q.quote_id);
    try {
      const res = await apiClient.generateQuotePdf(q.quote_id, q.product_quote_id);
      const url = res?.pdf_url || res?.data?.pdf_url;
      if (!url) throw new Error('The PDF could not be generated.');
      const link = document.createElement('a');
      link.href = url;
      link.download = `${q.estimate_number || 'Quotation'}.pdf`;
      link.target = '_blank';
      link.rel = 'noreferrer';
      document.body.appendChild(link);
      link.click();
      link.remove();
      onError('');
    } catch (err) {
      onError(err?.message || 'Failed to generate the PDF.');
    } finally {
      setPdfBusy('');
    }
  };

  const dialogs = dlg && (
    <>
      {dlg.kind === 'verify' && (
        <ConfirmDialog
          title="Verify this payment?"
          body={`${money(dlg.payment.amount)} by ${dlg.payment.meta}. Once verified it counts towards the quotation and can no longer be rejected.`}
          okLabel="Verify payment"
          tone="success"
          busy={busyKey === `pay:${dlg.payment.id}`}
          onOk={confirmVerify}
          onCancel={close}
        />
      )}
      {dlg.kind === 'reject' && (
        <RejectDialog
          what={`${money(dlg.payment.amount)} · ${dlg.payment.meta}`}
          busy={busyKey === `pay:${dlg.payment.id}`}
          onOk={confirmReject}
          onCancel={close}
        />
      )}
      {dlg.kind === 'status' && (
        <ConfirmDialog
          title={dlg.status === 'ACCEPTED' ? 'Mark this quotation as accepted?' : dlg.status === 'REJECTED' ? 'Mark this quotation as rejected?' : 'Reset this quotation to pending?'}
          body={dlg.status === 'REJECTED'
            ? 'It stays in the list as Rejected and can be reset to pending later. Nothing is deleted.'
            : dlg.status === 'ACCEPTED'
              ? 'Use this when the client has agreed but has not paid yet.'
              : 'It goes back to Sent so it can be accepted or rejected again.'}
          okLabel={dlg.status === 'ACCEPTED' ? 'Mark accepted' : dlg.status === 'REJECTED' ? 'Mark rejected' : 'Reset to pending'}
          tone={dlg.status === 'REJECTED' ? 'danger' : 'primary'}
          busy={busyKey === `status:${dlg.quote.quote_id}`}
          onOk={confirmStatus}
          onCancel={close}
        />
      )}
      {dlg.kind === 'wa' && (
        <ConfirmDialog
          title="Send this quotation on WhatsApp?"
          body={`${dlg.quote.estimate_number} will be sent to ${dlg.quote.payer_name || 'the payer'}${dlg.quote.payer_mobile ? ` (${dlg.quote.payer_mobile})` : ''}.`}
          okLabel="Send on WhatsApp"
          busy={sendBusy === dlg.quote.quote_id}
          onOk={sendWhatsApp}
          onCancel={close}
        />
      )}
    </>
  );

  return {
    dialogs,
    lastSentTick,
    pdfBusy,
    sendBusy,
    busyKey,
    askVerify: (quote, payment) => setDlg({ kind: 'verify', quote, payment }),
    askReject: (quote, payment) => setDlg({ kind: 'reject', quote, payment }),
    askStatus: (quote, status) => setDlg({ kind: 'status', quote, status }),
    askWhatsApp: (quote) => setDlg({ kind: 'wa', quote }),
    downloadPdf,
  };
};
