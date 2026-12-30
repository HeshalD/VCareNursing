import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Plus, Download, Send, Pencil, Trash2, RefreshCw, Lock } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import { ClientLink, PatientLink } from '../components/EntityLinks';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import PaymentAllocationModal from './PaymentAllocationModal';
import ReceiptSendPopup from './ReceiptSendPopup';
import InvoiceSendPopup from './InvoiceSendPopup';
import { CombinedPaymentBadge } from '../invoices/CombinedInvoiceStatus';
import {
  money, fmtDate, fmtDateTime, withHonorific, Pill, PAYMENT_STATUS_META, QUOTE_STATUS_META, computeQuoteVM,
  getQuoteStatusInfo, expandProductLineItems, mapPayment, getLastSent, BucketBar, PaymentCard, ConfirmDialog,
  btnCls, inputCls, cardCls, capCls, Skeleton, Spinner, ErrorBanner, useToast, useQuoteActions,
} from './quoteShared';

const EPS = 0.005;

// A service quotation can hold discounts and the care-rate lines. The registration fee line is
// managed from the client's registration fee, so it is never added here (the server enforces this).
const NEW_LINE_TEMPLATES = {
  DISCOUNT: { item_type: 'DISCOUNT', description: '', quantity: 1, unit_price: 0 },
  RATE_DAILY: { item_type: 'CHARGE', item_subtype: 'RATE_DAILY', description: 'Daily care rate', quantity: 1, unit_price: 0 },
  RATE_SHIFT: { item_type: 'CHARGE', item_subtype: 'RATE_SHIFT', description: 'Per-shift care rate', quantity: 1, unit_price: 0 },
};

const lineKind = (li) =>
  li.item_type === 'DISCOUNT' ? { label: 'Discount', tone: 'bad' }
    : li.is_registration_fee ? { label: 'Reg. fee', tone: 'vio' }
      : li.item_subtype === 'RATE_DAILY' ? { label: 'Daily rate', tone: 'info' }
        : li.item_subtype === 'RATE_SHIFT' ? { label: 'Shift rate', tone: 'info' }
          : { label: 'Charge', tone: 'mute' };

const rowAmount = (r) => {
  const amt = (parseFloat(r.quantity) || 0) * (parseFloat(r.unit_price) || 0);
  return r.item_type === 'DISCOUNT' ? -Math.abs(amt) : amt;
};

const rowError = (r) => {
  if (!String(r.description || '').trim()) return 'Add a description.';
  if (!(parseFloat(r.quantity) > 0)) return 'Quantity must be more than 0.';
  const price = parseFloat(r.unit_price);
  if (!(price >= 0)) return 'Unit price cannot be negative.';
  return '';
};

const stripKey = (r) => { const c = { ...r }; delete c._key; return c; };

let keySeq = 0;
const newKey = () => `row-${++keySeq}`;

const Row = ({ label, children }) => (
  <div className="flex justify-between gap-4 border-b border-slate-100 py-2 text-[13px] last:border-b-0">
    <span className="text-slate-500">{label}</span>
    <span className="text-right font-semibold text-slate-900">{children || '—'}</span>
  </div>
);

const Cap = ({ children, className = '' }) => <div className={`${capCls} ${className}`}>{children}</div>;

const LINE_GRID = 'grid grid-cols-[minmax(0,1fr)_60px_120px_130px] items-center gap-x-3 px-5';

const QuotationDetailsPage = () => {
  const { quoteId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { hasPermission } = useAdminAuth();
  const canEditLineItems = hasPermission ? hasPermission('QUOTATION_EDIT_LINE_ITEMS') : false;
  const navigate = useNavigate();
  const [toast, toastNode] = useToast();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [quote, setQuote] = useState(null);
  const [summary, setSummary] = useState(null);
  const [payments, setPayments] = useState([]);
  const [productLineItems, setProductLineItems] = useState([]);
  const [productPaid, setProductPaid] = useState(0);
  const [productInvoices, setProductInvoices] = useState([]);

  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showReceiptPopup, setShowReceiptPopup] = useState(false);
  const [showInvoicePopup, setShowInvoicePopup] = useState(false);
  const [invoiceReady, setInvoiceReady] = useState(false);
  const [sendingInvoice, setSendingInvoice] = useState(false);

  // In-place editing of the SERVICE quote's own line items.
  const [editing, setEditing] = useState(false);
  const [editRows, setEditRows] = useState([]);
  const [editTerms, setEditTerms] = useState('');
  const [editBaseline, setEditBaseline] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [tried, setTried] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);

  const loadReq = useRef(0);

  // Returns the freshly computed view-model so callers can tell whether a payment just settled it.
  const loadData = useCallback(async ({ silent = false } = {}) => {
    const req = ++loadReq.current;
    try {
      if (!silent) setLoading(true);
      const [quoteRes, progressRes, paymentsRes] = await Promise.all([
        apiClient.getQuoteDetails(quoteId),
        apiClient.getQuotePaymentProgress(quoteId),
        apiClient.getQuotePayments(quoteId),
      ]);
      const quoteData = quoteRes.data || null;

      let prodItems = [];
      let paidInvoices = [];
      // The companion PRODUCT quote is a separate record; its payments live in `invoices`, outside
      // payment-progress (which only sums the service quote's own payments).
      if (quoteData?.product_quote_id) {
        try {
          const productRes = await apiClient.getProductQuote(quoteData.product_quote_id);
          prodItems = expandProductLineItems(productRes?.data?.line_items);
        } catch { /* shown as no product lines */ }
        try {
          const invRes = await apiClient.getProductInvoices({ quote_id: quoteData.product_quote_id });
          const invoices = Array.isArray(invRes?.data) ? invRes.data : [];
          // A duplicate line-item invoice only mirrors the real invoice's status; counting it too would add the money twice.
          paidInvoices = invoices.filter((i) => i.status === 'PAID' && !i.is_duplicate);
        } catch { /* shown as nothing paid */ }
      }
      if (req !== loadReq.current) return null;

      setQuote(quoteData);
      setSummary(progressRes || null);
      setPayments((paymentsRes.payments || []).map(mapPayment));
      setProductLineItems(prodItems);
      setProductInvoices(paidInvoices);
      setProductPaid(paidInvoices.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0));
      setError('');

      const regItem = (quoteData?.line_items || []).find((li) => li.is_registration_fee);
      return computeQuoteVM({
        serviceTotal: progressRes?.total_amount ?? quoteData?.total_amount,
        servicePaid: progressRes?.total_paid,
        productTotal: prodItems.reduce((s, li) => s + (parseFloat(li.amount) || 0), 0),
        productPaid: paidInvoices.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0),
        regFeeAmount: regItem ? regItem.amount : 0,
      });
    } catch (err) {
      if (req === loadReq.current) setError(err.message || 'Failed to load quotation details');
      return null;
    } finally {
      if (req === loadReq.current) setLoading(false);
    }
  }, [quoteId]);

  useEffect(() => { if (quoteId) loadData(); }, [quoteId, loadData]);

  const actions = useQuoteActions({
    onNotify: toast,
    onError: setError,
    onChanged: () => loadData({ silent: true }),
  });

  // ── Derived numbers: the same view-model the list uses ───────────────────
  const productTotal = useMemo(() => productLineItems.reduce((s, li) => s + (parseFloat(li.amount) || 0), 0), [productLineItems]);
  const regItem = (quote?.line_items || []).find((li) => li.is_registration_fee);
  const vm = useMemo(() => computeQuoteVM({
    serviceTotal: summary?.total_amount ?? quote?.total_amount,
    servicePaid: summary?.total_paid,
    productTotal,
    productPaid,
    regFeeAmount: regItem ? regItem.amount : 0,
  }), [summary, quote, productTotal, productPaid, regItem]);

  const qs = getQuoteStatusInfo(quote?.status, vm.paid);
  const livePayments = payments.filter((p) => p.status !== 'REJECTED');
  const hasAnyPayment = livePayments.length > 0 || productInvoices.length > 0 || vm.paid > EPS;
  const nPay = payments.length + productInvoices.length;
  const canProceed = hasAnyPayment && !!quote?.request_id;
  const lastSent = actions.lastSentTick >= 0 && quote ? getLastSent(quote.quote_id) : '';

  // ── Editing ──────────────────────────────────────────────────────────────
  const snapshot = (rows, terms) => JSON.stringify([rows.map(stripKey), terms]);
  const dirty = editing && snapshot(editRows, editTerms) !== editBaseline;

  const startEditing = () => {
    const rows = (quote?.line_items || []).map((li) => ({
      _key: newKey(),
      line_item_id: li.line_item_id,
      item_type: li.item_type,
      description: li.description,
      quantity: li.quantity,
      unit_price: li.unit_price,
      is_registration_fee: !!li.is_registration_fee,
      item_subtype: li.item_subtype || null,
    }));
    const terms = quote?.terms_conditions || '';
    setEditRows(rows);
    setEditTerms(terms);
    setEditBaseline(snapshot(rows, terms));
    setTried(false);
    setEditing(true);
  };

  const endEditing = () => { setEditing(false); setEditRows([]); setDiscardOpen(false); setTried(false); };
  const cancelEditing = () => { if (dirty) setDiscardOpen(true); else endEditing(); };

  useEffect(() => {
    if (searchParams.get('edit') !== '1' || loading || !quote) return;
    if (canEditLineItems && !hasAnyPayment && !editing) startEditing();
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, loading]);

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const updateRow = (key, patch) => setEditRows((prev) => prev.map((r) => (r._key === key ? { ...r, ...patch } : r)));
  const addRow = (kind) => setEditRows((prev) => [...prev, { _key: newKey(), ...NEW_LINE_TEMPLATES[kind] }]);
  const removeRow = (key) => setEditRows((prev) => prev.filter((r) => r._key !== key));

  const chargesTotal = editRows.filter((r) => r.item_type !== 'DISCOUNT').reduce((s, r) => s + rowAmount(r), 0);
  const discountsTotal = editRows.filter((r) => r.item_type === 'DISCOUNT').reduce((s, r) => s + Math.abs(rowAmount(r)), 0);
  const newServiceTotal = chargesTotal - discountsTotal;
  const discountTooBig = discountsTotal > chargesTotal + EPS;
  const hasRowErrors = editRows.some((r) => rowError(r));

  const saveEdits = async () => {
    setTried(true);
    if (editRows.length === 0) { setError('Add at least one line item before saving.'); return; }
    if (hasRowErrors || discountTooBig) return;
    setEditSaving(true);
    try {
      await apiClient.updateQuoteLineItems(quoteId, {
        line_items: editRows.map((r) => ({ ...stripKey(r), description: r.description.trim() })),
        terms_conditions: editTerms,
      });
      toast('Quotation updated.');
      endEditing();
      await loadData({ silent: true });
    } catch (err) {
      setError(err.message || 'Failed to update quotation line items');
    } finally {
      setEditSaving(false);
    }
  };

  const handleSendInvoice = async () => {
    setSendingInvoice(true);
    try {
      await apiClient.sendCombinedInvoice(quoteId);
      setError('');
      toast('Invoice sent to the client.');
    } catch (err) {
      setError(err.message || 'Failed to send invoice');
    } finally {
      setSendingInvoice(false);
    }
  };

  const copyInvoiceCode = async () => {
    try { await navigator.clipboard.writeText(quote.invoice_code); toast('Invoice number copied.'); } catch { /* clipboard blocked */ }
  };

  const onPaymentRecorded = async () => {
    setShowPaymentModal(false);
    toast('Payment recorded.');
    const fresh = await loadData({ silent: true });
    setInvoiceReady(!!fresh && fresh.rem <= 0.01);
    setShowReceiptPopup(true);
  };

  // The invoice PDF is made after the payment is saved: show it when it is ready.
  const invoicePending = !!quote && !quote.invoice_pdf_url && quote.invoice_payment_status !== 'PENDING';
  useEffect(() => {
    if (!invoicePending || editing) return undefined;
    let left = 6;
    const timer = setInterval(() => { left -= 1; if (left < 0) clearInterval(timer); else loadData({ silent: true }); }, 5000);
    return () => clearInterval(timer);
  }, [invoicePending, editing, loadData]);

  const quoteRow = quote ? { ...quote, quote_id: quote.quote_id, product_quote_id: quote.product_quote_id } : null;
  const payerDisplay = quote ? withHonorific(quote.client_honorific, quote.payer_name) : '';
  const payMeta = PAYMENT_STATUS_META[vm.status];
  const qMeta = QUOTE_STATUS_META[qs.status] || { label: qs.status, tone: 'mute' };
  const editLockedReason = hasAnyPayment ? 'Line items can\'t be edited once a payment has been recorded.' : '';

  const serviceRows = quote?.line_items || [];
  const productRows = productLineItems;

  return (
    <AdminLayout
      title="Quotation Details"
      subtitle="Summary of the selected quotation and all payments recorded against it."
      actions={
        <button type="button" onClick={() => loadData({ silent: true })} title="Refresh" className={btnCls('default', 'sm')}>
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      }
    >
      {toastNode}
      <div className="mx-auto flex max-w-[1240px] flex-col gap-3.5">
        <div>
          <button type="button" onClick={() => navigate('/admin/quotations')} className={btnCls('ghost', 'sm')}><ArrowLeft className="h-3.5 w-3.5" /> Quotations</button>
        </div>
        <ErrorBanner message={error} onDismiss={() => setError('')} />

        {loading && !quote ? (
          <div className="space-y-3.5">
            <div className={`${cardCls} p-5`}><Skeleton className="h-6 w-64" /><Skeleton className="mt-3 h-4 w-80" /></div>
            <div className={`${cardCls} flex gap-12 p-5`}>{[0, 1, 2, 3].map((i) => <div key={i}><Skeleton className="h-3 w-16" /><Skeleton className="mt-2 h-6 w-28" /></div>)}</div>
            <div className="grid gap-4 lg:grid-cols-[1fr_340px]"><Skeleton className="h-64" /><Skeleton className="h-64" /></div>
          </div>
        ) : !quote ? (
          <div className={`${cardCls} p-8 text-center text-sm text-slate-500`}>Quotation not found.</div>
        ) : (
          <>
            {/* Header */}
            <div className={`${cardCls} flex flex-wrap items-start justify-between gap-x-5 gap-y-3.5 px-[22px] py-[18px]`}>
              <div className="min-w-[260px]">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-xl font-semibold text-slate-900">{quote.estimate_number}</h1>
                  <Pill tone={payMeta.tone}>{payMeta.label}</Pill>
                  <Pill tone={qMeta.tone}>{qMeta.label}</Pill>
                  <Pill tone={quote.invoice_code ? 'ok' : 'mute'}>{quote.invoice_code ? 'Invoiced' : 'Not invoiced'}</Pill>
                </div>
                <div className="mt-1.5 text-sm">
                  <span className="font-semibold text-slate-900"><ClientLink id={quote.request_client_id}>{payerDisplay}</ClientLink></span>
                  <span className="text-[13px] text-slate-500"> · <PatientLink id={quote.patient_id}>{quote.patient_name}</PatientLink> · {quote.service_type}</span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {qs.canDecide && (
                  <>
                    <button type="button" className={btnCls('default')} onClick={() => actions.askStatus(quoteRow, 'ACCEPTED')}>Mark accepted</button>
                    <button type="button" className={btnCls('default')} onClick={() => actions.askStatus(quoteRow, 'REJECTED')}>Mark rejected</button>
                  </>
                )}
                {qs.canReset && <button type="button" className={btnCls('default')} onClick={() => actions.askStatus(quoteRow, 'SENT')}>Reset to pending</button>}
                {canProceed && (
                  <button type="button" className={btnCls('default')} onClick={() => navigate(`/admin/service-requests/${quote.request_id}/summary`)}>
                    Proceed to service request <ArrowRight className="h-4 w-4" />
                  </button>
                )}
                {vm.canRecord && (
                  <button type="button" className={btnCls('primary')} onClick={() => setShowPaymentModal(true)}><Plus className="h-4 w-4" /> Record payment</button>
                )}
              </div>
            </div>

            {/* Summary strip */}
            <div className={`${cardCls} flex flex-wrap items-end gap-x-12 gap-y-3 px-6 py-3.5`}>
              <div><Cap>Total</Cap><div className="mt-1 text-xl font-bold tabular-nums">{money(vm.total)}</div></div>
              <div><Cap>Paid</Cap><div className="mt-1 text-xl font-bold tabular-nums text-emerald-700">{money(vm.paid)}</div></div>
              <div><Cap>Remaining</Cap><div className="mt-1 text-xl font-bold tabular-nums text-amber-700">{money(vm.rem)}</div></div>
              <div><Cap>Payments</Cap><div className="mt-1 text-xl font-bold tabular-nums">{nPay}</div></div>
            </div>

            {vm.over && (
              <div role="alert" className="rounded-[10px] border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">
                Overpaid by {money(vm.overBy)}. Paid is more than the quotation total, so recording more payments is blocked. Review the payments below.
              </div>
            )}

            <div className="flex flex-wrap items-start gap-4">
              <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-4">
                {/* Progress */}
                <div className={`${cardCls} px-[22px] py-[18px]`}>
                  <div className="mb-2.5 flex items-center justify-between"><b className="text-sm">Payment progress</b><span className="text-[13px] text-slate-500">{vm.pct}% paid</span></div>
                  <BucketBar buckets={vm.buckets} />
                  {vm.regFee && (
                    <div className={`mt-3 flex justify-between gap-2.5 rounded-[10px] border px-3 py-2 text-[13px] ${vm.regFee.settled ? 'border-emerald-200 bg-emerald-50' : 'border-amber-200 bg-amber-50'}`}>
                      <span className="text-slate-600">Registration fee is filled first: {money(vm.regFee.allocated)} of {money(vm.regFee.amount)}</span>
                      <b className={vm.regFee.settled ? 'text-emerald-700' : 'text-amber-700'}>{vm.regFee.settled ? 'Settled' : `${money(vm.regFee.remaining)} remaining`}</b>
                    </div>
                  )}
                </div>

                {/* Line items */}
                <div className={`${cardCls} overflow-hidden`}>
                  <div className="flex items-center justify-between gap-2.5 border-b border-slate-100 px-5 py-3">
                    <b className="text-sm">Line items</b>
                    {canEditLineItems && !editing && (
                      <button type="button" className={btnCls('default', 'sm')} disabled={!!editLockedReason} title={editLockedReason || 'Add, change or remove line items'} onClick={startEditing}>
                        {editLockedReason ? <Lock className="h-3 w-3" /> : <Pencil className="h-3 w-3" />} Edit
                      </button>
                    )}
                  </div>
                  {canEditLineItems && editLockedReason && !editing && (
                    <div className="border-b border-slate-100 bg-slate-50 px-5 py-2 text-xs text-slate-500">{editLockedReason}</div>
                  )}

                  {!editing ? (
                    serviceRows.length === 0 && productRows.length === 0 ? (
                      <p className="px-5 py-6 text-sm text-slate-500">No quotation line items available.</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <div className="min-w-[520px]">
                          <div className={`${LINE_GRID} min-h-[40px] border-b border-slate-200 bg-slate-50 text-xs font-bold uppercase tracking-wide text-slate-500`}>
                            <div>Description</div><div className="text-right">Qty</div><div className="text-right">Unit price</div><div className="text-right">Amount</div>
                          </div>
                          <Cap className="px-5 pb-1 pt-2">Service charges</Cap>
                          {serviceRows.map((li) => {
                            const kind = lineKind(li);
                            const disc = li.item_type === 'DISCOUNT';
                            const amt = Math.abs(parseFloat(li.amount) || 0);
                            return (
                              <div key={li.line_item_id} className={`${LINE_GRID} min-h-[42px] border-b border-slate-100 text-sm`}>
                                <div className="text-slate-700">{li.description} <Pill small tone={kind.tone}>{kind.label}</Pill></div>
                                <div className="text-right tabular-nums text-slate-500">{li.quantity}</div>
                                <div className="text-right tabular-nums text-slate-500">{money(li.unit_price)}</div>
                                <div className={`text-right font-semibold tabular-nums ${disc ? 'text-red-700' : 'text-slate-900'}`}>{disc ? `(${money(amt)})` : money(amt)}</div>
                              </div>
                            );
                          })}
                          <div className={`${LINE_GRID} min-h-[38px] bg-slate-50 text-sm`}>
                            <div className="font-semibold">Service subtotal</div><div /><div /><div className="text-right font-bold tabular-nums">{money(vm.serviceTotal)}</div>
                          </div>

                          {productRows.length > 0 && (
                            <>
                              <Cap className="px-5 pb-1 pt-2.5">Products &amp; rentals <span className="font-medium normal-case tracking-normal"> · edited in the quotation builder</span></Cap>
                              {productRows.map((li) => (
                                <div key={li.line_item_id} className={`${LINE_GRID} min-h-[42px] border-b border-slate-100 text-sm`}>
                                  <div className="text-violet-700">{li.description}</div>
                                  <div className="text-right tabular-nums text-slate-500">{li.quantity}</div>
                                  <div className="text-right tabular-nums text-slate-500">{money(li.unit_price)}</div>
                                  <div className="text-right font-semibold tabular-nums text-violet-700">{money(li.amount)}</div>
                                </div>
                              ))}
                              <div className={`${LINE_GRID} min-h-[38px] bg-slate-50 text-sm`}>
                                <div className="font-semibold">Products &amp; rentals subtotal</div><div /><div />
                                <div className="text-right font-bold tabular-nums text-violet-700">{money(vm.productTotal)}</div>
                              </div>
                            </>
                          )}

                          <div className="px-5 pb-3.5 pt-2.5 text-[13px]">
                            <div className="flex justify-between py-1.5 text-[15px] font-bold"><span>Total</span><span className="tabular-nums">{money(vm.total)}</span></div>
                            <div className="flex justify-between py-1.5"><span className="text-slate-500">Paid</span><span className="tabular-nums text-emerald-700">{money(vm.paid)}</span></div>
                            <div className="flex justify-between py-1.5"><span className="text-slate-500">Remaining</span><span className="tabular-nums text-amber-700">{money(vm.rem)}</span></div>
                          </div>
                        </div>
                      </div>
                    )
                  ) : (
                    <div className="flex flex-col gap-2.5 px-5 py-3.5">
                      {editRows.map((r) => {
                        const err = tried ? rowError(r) : '';
                        const kind = lineKind(r);
                        const locked = !!r.is_registration_fee;
                        const amt = rowAmount(r);
                        const bad = (cond) => (err && cond ? 'border-red-500' : '');
                        return (
                          <div key={r._key} className="flex flex-wrap items-center gap-2 rounded-[10px] border border-slate-200 p-2.5">
                            <input
                              aria-label="Description"
                              placeholder="Description"
                              value={r.description || ''}
                              disabled={locked}
                              onChange={(e) => updateRow(r._key, { description: e.target.value })}
                              className={`${inputCls} min-w-[200px] flex-1 ${bad(!String(r.description || '').trim())}`}
                            />
                            <Pill tone={kind.tone} className="min-w-[84px] justify-center">{kind.label}</Pill>
                            <input
                              type="number" min="0" aria-label="Quantity" value={r.quantity ?? ''} disabled={locked}
                              onChange={(e) => updateRow(r._key, { quantity: e.target.value })} onWheel={(e) => e.target.blur()}
                              className={`${inputCls} !w-[72px] ${bad(!(parseFloat(r.quantity) > 0))}`}
                            />
                            <input
                              type="number" min="0" aria-label="Unit price" value={r.unit_price ?? ''} disabled={locked}
                              onChange={(e) => updateRow(r._key, { unit_price: e.target.value })} onWheel={(e) => e.target.blur()}
                              className={`${inputCls} !w-[120px] ${bad(!(parseFloat(r.unit_price) >= 0))}`}
                            />
                            <span className={`w-[110px] text-right text-sm font-semibold tabular-nums ${amt < 0 ? 'text-red-700' : 'text-slate-900'}`}>{amt < 0 ? `(${money(-amt)})` : money(amt)}</span>
                            <button
                              type="button" aria-label="Remove line" disabled={locked}
                              title={locked ? 'The registration fee line is managed from the client\'s registration fee' : 'Remove line'}
                              onClick={() => removeRow(r._key)}
                              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-slate-400"
                            >
                              {locked ? <Lock className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />}
                            </button>
                            {err && <p className="basis-full text-xs text-red-700">{err}</p>}
                          </div>
                        );
                      })}
                      <div className="flex flex-wrap gap-2">
                        {[['DISCOUNT', '+ Discount'], ['RATE_DAILY', '+ Daily rate'], ['RATE_SHIFT', '+ Shift rate']].map(([k, t]) => (
                          <button key={k} type="button" onClick={() => addRow(k)} className="rounded-full border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-semibold text-slate-600 hover:bg-slate-100">{t}</button>
                        ))}
                      </div>
                      {discountTooBig && <p className="text-xs text-red-700">A discount can&apos;t be more than the total charges.</p>}
                      <div>
                        <label htmlFor="quote-terms" className="mb-1 block text-xs font-semibold text-slate-600">Terms &amp; conditions</label>
                        <textarea id="quote-terms" rows={3} value={editTerms} onChange={(e) => setEditTerms(e.target.value)} className={`${inputCls} !h-auto py-2`} />
                      </div>
                      <p className="text-xs text-slate-500">The registration fee line is managed from the client&apos;s registration fee. Products and rentals are edited in the quotation builder.</p>
                    </div>
                  )}
                </div>
              </div>

              {/* Right column */}
              <div className="flex min-w-[300px] flex-[1_1_340px] flex-col gap-4">
                <div className={`${cardCls} px-5 py-4`}>
                  <b className="text-sm">Details</b>
                  <div className="mt-1.5">
                    <Row label="Payer"><ClientLink id={quote.request_client_id} className="text-blue-700">{payerDisplay}</ClientLink></Row>
                    <Row label="Mobile">{formatMobileNumber(quote.payer_mobile)}</Row>
                    <Row label="Care profile"><PatientLink id={quote.patient_id}>{quote.patient_name}</PatientLink></Row>
                    <Row label="Service">{quote.service_type}</Row>
                    <Row label="Request status">{quote.request_status || 'N/A'}</Row>
                    <Row label="Created">{fmtDate(quote.created_at)}</Row>
                  </div>
                </div>

                <div className={`${cardCls} px-5 py-4`}>
                  <b className="text-sm">Documents</b>
                  <Cap className="mb-1.5 mt-2.5">Quotation</Cap>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={btnCls('default', 'sm')} disabled={actions.pdfBusy === quote.quote_id} onClick={() => actions.downloadPdf(quoteRow)}>
                      {actions.pdfBusy === quote.quote_id ? <Spinner className="h-3 w-3" /> : <Download className="h-3.5 w-3.5" />} Download PDF
                    </button>
                    <button type="button" className={btnCls('default', 'sm')} disabled={actions.sendBusy === quote.quote_id} onClick={() => actions.askWhatsApp(quoteRow)}>
                      {actions.sendBusy === quote.quote_id ? <Spinner className="h-3 w-3" /> : <Send className="h-3.5 w-3.5" />} Resend on WhatsApp
                    </button>
                  </div>
                  <p className="mt-1.5 text-xs text-slate-500">{lastSent ? `Last sent ${fmtDateTime(lastSent)} from this browser.` : 'Not sent yet from here.'}</p>

                  <Cap className="mb-1.5 mt-3.5">Combined invoice</Cap>
                  {quote.invoice_pdf_url ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" title="Copy invoice number" onClick={copyInvoiceCode} className={`${btnCls('ghost', 'sm')} font-mono`}>{quote.invoice_code}</button>
                      <CombinedPaymentBadge status={quote.invoice_payment_status} />
                      <a href={quote.invoice_pdf_url} target="_blank" rel="noreferrer" className={btnCls('default', 'sm')}><Download className="h-3.5 w-3.5" /> Download</a>
                      <button type="button" className={btnCls('primary', 'sm')} disabled={sendingInvoice} onClick={handleSendInvoice}>
                        {sendingInvoice ? <Spinner className="h-3 w-3" /> : <Send className="h-3.5 w-3.5" />} Send to client
                      </button>
                    </div>
                  ) : (
                    <p className="text-[13px] text-slate-500">{invoicePending ? 'Being prepared. It will show here in a moment.' : 'Made automatically with the first payment, or when the booking is created.'}</p>
                  )}
                </div>

                <div className={`${cardCls} px-5 py-4`}>
                  <div className="mb-2.5 flex items-center justify-between"><b className="text-sm">Payments</b><span className="text-xs text-slate-500">{nPay}</span></div>
                  {nPay === 0 ? (
                    <p className="text-[13px] text-slate-500">No payments recorded yet.</p>
                  ) : (
                    <div>
                      {productInvoices.map((inv) => (
                        <div key={inv.invoice_id || inv.invoice_code} className="mb-3 rounded-[10px] border border-violet-200 bg-violet-50/50 p-3">
                          <div className="flex items-center justify-between gap-2">
                            <b className="tabular-nums text-violet-900">{money(inv.amount)}</b>
                            <Pill tone="vio">Paid</Pill>
                          </div>
                          <p className="mt-0.5 text-xs text-violet-700">Products &amp; rentals ({inv.invoice_code}){inv.paid_at ? ` · ${fmtDate(inv.paid_at)}` : ''}</p>
                        </div>
                      ))}
                      {payments.map((p) => (
                        <PaymentCard
                          key={p.id}
                          payment={p}
                          showExtras
                          busy={actions.busyKey === `pay:${p.id}`}
                          onVerify={(pay) => actions.askVerify(quoteRow, pay)}
                          onReject={(pay) => actions.askReject(quoteRow, pay)}
                          onReceipt={() => { setInvoiceReady(false); setShowReceiptPopup(true); }}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {editing && (
              <div className="sticky bottom-3 z-20">
                <div className={`${cardCls} flex flex-wrap items-center gap-x-5 gap-y-3 px-[18px] py-3 shadow-[0_8px_24px_rgba(15,23,42,0.14)]`}>
                  <div className="flex min-w-[200px] flex-1 items-center gap-2">
                    <span className={`h-[9px] w-[9px] rounded-full ${dirty ? 'bg-amber-500' : 'bg-slate-400'}`} />
                    <span className="text-sm font-semibold text-slate-700">{dirty ? 'Unsaved changes' : 'No changes yet'}</span>
                  </div>
                  <div className="text-right"><Cap>New service total</Cap><div className="text-lg font-bold tabular-nums">{money(newServiceTotal)}</div></div>
                  <button type="button" className={btnCls('default')} disabled={editSaving} onClick={cancelEditing}>Cancel</button>
                  <button type="button" className={btnCls('primary')} disabled={editSaving || !dirty} onClick={saveEdits}>{editSaving && <Spinner />} Save changes</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {showPaymentModal && quote && (
        <PaymentAllocationModal quoteId={quote.quote_id} onClose={() => setShowPaymentModal(false)} onRecorded={onPaymentRecorded} />
      )}

      {discardOpen && (
        <ConfirmDialog
          title="Discard your changes?"
          body="The edits you made to the line items have not been saved and will be lost."
          okLabel="Discard changes"
          cancelLabel="Keep editing"
          tone="danger"
          onOk={endEditing}
          onCancel={() => setDiscardOpen(false)}
        />
      )}

      {actions.dialogs}

      {/* Receipt is offered after every payment; the invoice only once nothing is left to pay. */}
      <ReceiptSendPopup
        open={showReceiptPopup}
        clientId={quote?.request_client_id}
        payerName={quote?.payer_name}
        payerMobile={quote?.payer_mobile}
        onClose={() => {
          setShowReceiptPopup(false);
          if (invoiceReady) setShowInvoicePopup(true);
        }}
      />
      <InvoiceSendPopup
        open={showInvoicePopup}
        quoteId={quote?.quote_id}
        payerName={quote?.payer_name}
        payerMobile={quote?.payer_mobile}
        onClose={() => setShowInvoicePopup(false)}
      />
    </AdminLayout>
  );
};

export default QuotationDetailsPage;
