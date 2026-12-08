import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FileText, RefreshCw, X, Plus, Download, Send, ExternalLink } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import { ClientLink } from '../components/EntityLinks';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import PaymentAllocationModal from './PaymentAllocationModal';
import ReceiptSendPopup from './ReceiptSendPopup';
import InvoiceSendPopup from './InvoiceSendPopup';
import {
  money, fmtDate, withHonorific, Pill, PAYMENT_STATUS_META, QUOTE_STATUS_META, computeQuoteVM,
  getQuoteStatusInfo, mapPayment, BucketBar, MiniBar, PaymentCard, btnCls, inputCls, cardCls, capCls,
  Skeleton, Spinner, ErrorBanner, useToast, useQuoteActions,
} from './quoteShared';

const PAGE_SIZE = 25;
const GRID = 'grid grid-cols-[minmax(120px,.9fr)_minmax(160px,1.3fr)_minmax(160px,1.3fr)_112px_112px_112px_170px_112px] items-center gap-x-3 px-5';

const PAYMENT_FILTERS = [['ALL', 'All'], ['UNPAID', 'Unpaid'], ['PART', 'Partially paid'], ['FULL', 'Fully paid'], ['OVER', 'Overpaid']];
const INVOICE_FILTERS = [['ALL', 'All'], ['INV', 'Invoiced'], ['NOT', 'Not invoiced']];
const QUOTE_FILTERS = [['ALL', 'All'], ['SENT', 'Sent'], ['ACCEPTED', 'Accepted'], ['REJECTED', 'Rejected']];
const PERIOD_FILTERS = [['all', 'All time'], ['this', 'This month'], ['prev', 'Previous month']];

// ── Segmented control ───────────────────────────────────────────────────────
const Seg = ({ label, options, value, onChange }) => (
  <div className="flex items-center gap-2">
    <span className={capCls}>{label}</span>
    <div className="inline-flex flex-wrap gap-0.5 rounded-[10px] bg-slate-100 p-[3px]">
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          onClick={() => onChange(key)}
          aria-pressed={value === key}
          className={`rounded-lg px-3 py-1.5 text-[13px] font-semibold transition-colors ${value === key ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
        >
          {text}
        </button>
      ))}
    </div>
  </div>
);

// A list row, with everything the table and quick view show worked out once.
const buildRow = (quote) => {
  const lineItems = Array.isArray(quote.line_items) ? quote.line_items : [];
  const regItem = lineItems.find((li) => li.is_registration_fee);
  const vm = computeQuoteVM({
    serviceTotal: quote.total_amount,
    servicePaid: quote.total_paid,
    productTotal: quote.product_total,
    productPaid: quote.product_paid,
    regFeeAmount: regItem ? regItem.amount : 0,
  });
  const qs = getQuoteStatusInfo(quote.status, vm.paid);
  return {
    request_id: quote.request_id,
    quote_id: quote.quote_id,
    client_id: quote.client_id || null,
    estimate_number: quote.estimate_number || '-',
    payer_name: withHonorific(quote.client_honorific, quote.payer_name),
    payer_mobile: quote.payer_mobile,
    patient_name: quote.patient_name,
    service_type: quote.service_type,
    quote_status: quote.status,
    effective_status: qs.status,
    product_quote_id: quote.product_quote_id || null,
    invoice_code: quote.invoice_code || null,
    created_at: quote.created_at,
    vm,
  };
};

const QuotationsPage = () => {
  const navigate = useNavigate();
  const [toast, toastNode] = useToast();

  const [rows, setRows] = useState([]); // the loaded page(s) of the filtered list, in server order
  const [facets, setFacets] = useState([]);
  const [summary, setSummary] = useState({ count: 0, total: 0, paid: 0, rem: 0, with_balance: 0, over: 0 });
  const [everLoaded, setEverLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [pf, setPf] = useState('ALL');
  const [inf, setInf] = useState('ALL');
  const [qf, setQf] = useState('ALL');
  const [per, setPer] = useState('all');
  const [sort, setSort] = useState({ key: 'date', dir: -1 });
  const [limit, setLimit] = useState(PAGE_SIZE);

  // The quick view is selected by id and never by position, so refetches cannot move it.
  const [selectedId, setSelectedId] = useState(null);
  const [payments, setPayments] = useState([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [paymentsFor, setPaymentsFor] = useState(null);

  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showReceiptPopup, setShowReceiptPopup] = useState(false);
  const [receiptTarget, setReceiptTarget] = useState(null);
  const [showInvoicePopup, setShowInvoicePopup] = useState(false);
  const [invoiceTarget, setInvoiceTarget] = useState(null);

  // Request counters: only the newest response of each kind may touch state.
  const listReq = useRef(0);
  const payReq = useRef(0);

  // The server filters, sorts, pages and totals; one request replaces the old one-call-per-request
  // fan-out. "Show more" asks for a larger first page so a refetch never moves the list.
  const queryRef = useRef({});
  const fetchQuotations = useCallback(async ({ silent = false } = {}) => {
    const req = ++listReq.current;
    if (!silent) setLoading(true);
    try {
      const res = await apiClient.listQuotations(queryRef.current);
      if (req !== listReq.current) return null; // a newer fetch is in flight
      const built = (res.data || []).map(buildRow);
      setRows(built);
      setFacets(res.facets || []);
      setSummary(res.summary || { count: 0, total: 0, paid: 0, rem: 0, with_balance: 0, over: 0 });
      setEverLoaded(true);
      setError('');
      return built;
    } catch (err) {
      if (req === listReq.current) setError(err.message || 'Failed to load quotations');
      return null;
    } finally {
      if (req === listReq.current) setLoading(false);
    }
  }, []);

  const fetchPayments = useCallback(async (quoteId) => {
    const req = ++payReq.current;
    setPaymentsLoading(true);
    try {
      const res = await apiClient.getQuotePayments(quoteId);
      if (req !== payReq.current) return;
      setPayments((res.payments || []).map(mapPayment));
      setPaymentsFor(quoteId);
    } catch (err) {
      if (req !== payReq.current) return;
      setPayments([]);
      setPaymentsFor(quoteId);
      setError(err.message || 'Failed to load this quotation\'s payments');
    } finally {
      if (req === payReq.current) setPaymentsLoading(false);
    }
  }, []);


  useEffect(() => {
    if (selectedId) fetchPayments(selectedId);
    else { payReq.current += 1; setPayments([]); setPaymentsFor(null); }
  }, [selectedId, fetchPayments]);

  const [selectedCache, setSelectedCache] = useState(null);
  const selected = useMemo(
    () => rows.find((r) => r.quote_id === selectedId) || (selectedCache?.quote_id === selectedId ? selectedCache : null),
    [rows, selectedId, selectedCache]
  );
  useEffect(() => {
    const hit = rows.find((r) => r.quote_id === selectedId);
    if (hit) setSelectedCache(hit);
  }, [rows, selectedId]);

  const actions = useQuoteActions({
    onNotify: toast,
    onError: setError,
    // Same selected id afterwards: refetch quietly, then the payments of that quote.
    onChanged: async (quoteId) => {
      await Promise.all([fetchQuotations({ silent: true }), quoteId === selectedId ? fetchPayments(quoteId) : Promise.resolve()]);
    },
  });

  // ── Filtering / sorting (all done by the server) ─────────────────────────
  const term = search.trim();
  const periodRange = useMemo(() => {
    if (per === 'all') return { from: '', to: '' };
    const now = new Date();
    const start = per === 'this' ? new Date(now.getFullYear(), now.getMonth(), 1) : new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    return { from: start.toISOString(), to: end.toISOString() }; // the browser's own month boundaries
  }, [per]);

  useEffect(() => {
    queryRef.current = {
      page: 1,
      page_size: limit,
      sort: sort.key,
      dir: sort.dir === 1 ? 'asc' : 'desc',
      search: term,
      payment: pf === 'ALL' ? '' : pf,
      invoice: inf === 'ALL' ? '' : inf,
      quote_status: qf === 'ALL' ? '' : qf,
      from: periodRange.from,
      to: periodRange.to,
    };
    // Changing a filter shows the loading state; "show more" does not.
    fetchQuotations({ silent: limit > PAGE_SIZE });
  }, [limit, sort, term, pf, inf, qf, periodRange, fetchQuotations]);

  // Counts for the segmented filters come from the server's (payment status x invoiced) breakdown.
  const facetCount = (payKey, invKey) => facets
    .filter((f) => (payKey === 'ALL' || f.pay_status === payKey) && (invKey === 'ALL' || (invKey === 'INV') === f.has_invoice))
    .reduce((n, f) => n + f.n, 0);
  const payCount = (k) => facetCount(k, inf);
  const invCount = (k) => facetCount(pf, k);

  const filtered = { length: summary.count };
  const sums = { total: summary.total, paid: summary.paid, rem: summary.rem, withBalance: summary.with_balance, over: summary.over };

  const resetLimit = (fn) => (v) => { fn(v); setLimit(PAGE_SIZE); };
  const sortBy = (key) => setSort((s) => ({ key, dir: s.key === key ? -s.dir : -1 }));
  const arrow = (key) => (sort.key === key ? (sort.dir === 1 ? ' ↑' : ' ↓') : '');
  const clearFilters = () => { setSearchDraft(''); setSearch(''); setPf('ALL'); setInf('ALL'); setQf('ALL'); setPer('all'); setLimit(PAGE_SIZE); };
  const filtersActive = !!(term || pf !== 'ALL' || inf !== 'ALL' || qf !== 'ALL' || per !== 'all');

  // ── Payment recorded ─────────────────────────────────────────────────────
  // Receipt is offered after every payment; the invoice only once nothing is left to pay.
  const handlePaymentRecorded = async () => {
    setShowPaymentModal(false);
    toast('Payment recorded.');
    setError('');
    const target = selected;
    if (target) {
      setReceiptTarget({ clientId: target.client_id, payerName: target.payer_name, payerMobile: target.payer_mobile });
      const [fresh] = await Promise.all([fetchQuotations({ silent: true }), fetchPayments(target.quote_id)]);
      const updated = (fresh || []).find((q) => q.quote_id === target.quote_id);
      setInvoiceTarget(updated && updated.vm.rem <= 0.01 ? { quoteId: updated.quote_id, payerName: updated.payer_name, payerMobile: updated.payer_mobile } : null);
    } else {
      await fetchQuotations({ silent: true });
      setInvoiceTarget(null);
    }
    setShowReceiptPopup(true);
  };

  // Escape closes the slide-over unless something sits on top of it.
  useEffect(() => {
    if (!selectedId) return undefined;
    const onKey = (e) => { if (e.key === 'Escape' && !showPaymentModal && !actions.dialogs) setSelectedId(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, showPaymentModal, actions.dialogs]);

  const visible = rows;

  return (
    <AdminLayout
      title="Quotations"
      subtitle="Track quotation payments, record payments and verify them"
      actions={
        <button type="button" onClick={() => fetchQuotations()} className={btnCls('default')} disabled={loading}>
          {loading ? <Spinner className="h-4 w-4" /> : <RefreshCw className="h-4 w-4" />} Refresh
        </button>
      }
    >
      {toastNode}
      <div className="mx-auto flex max-w-[1240px] flex-col gap-3.5">
        <ErrorBanner message={error} onDismiss={() => setError('')} />

        {/* Summary strip */}
        <div className={`${cardCls} flex flex-wrap items-end gap-x-12 gap-y-3.5 px-6 py-4`}>
          {loading && !everLoaded ? (
            [0, 1, 2, 3].map((i) => <div key={i}><Skeleton className="h-3 w-20" /><Skeleton className="mt-2 h-6 w-32" /></div>)
          ) : (
            <>
              <div><div className={capCls}>Total quoted</div><div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">{money(sums.total)}</div><div className="text-xs text-slate-500">{filtered.length} quotations</div></div>
              <div><div className={capCls}>Collected</div><div className="mt-1 text-xl font-bold tabular-nums text-emerald-700">{money(sums.paid)}</div><div className="text-xs text-slate-500">{sums.total > 0 ? `${Math.round((sums.paid / sums.total) * 100)}% of quoted` : ' '}</div></div>
              <div><div className={capCls}>Outstanding</div><div className="mt-1 text-xl font-bold tabular-nums text-amber-700">{money(sums.rem)}</div><div className="text-xs text-slate-500">{sums.withBalance} with a balance</div></div>
              <div><div className={capCls}>Overpaid</div><div className={`mt-1 text-xl font-bold tabular-nums ${sums.over ? 'text-red-700' : 'text-slate-900'}`}>{sums.over}</div><div className="text-xs text-slate-500">{sums.over ? 'Needs review' : 'None'}</div></div>
            </>
          )}
        </div>

        {/* Filter bar */}
        <div className={`${cardCls} flex flex-col gap-2.5 px-[18px] py-3`}>
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <Seg label="Payment" value={pf} onChange={resetLimit(setPf)} options={PAYMENT_FILTERS.map(([k, t]) => [k, `${t} · ${payCount(k)}`])} />
              <Seg label="Invoice" value={inf} onChange={resetLimit(setInf)} options={INVOICE_FILTERS.map(([k, t]) => [k, `${t} · ${invCount(k)}`])} />
            </div>
            <input
              type="text"
              aria-label="Search quotations"
              placeholder="Search estimate, client, care profile, then Enter"
              value={searchDraft}
              onChange={(e) => { setSearchDraft(e.target.value); if (e.target.value === '') { setSearch(''); setLimit(PAGE_SIZE); } }}
              onKeyDown={(e) => { if (e.key === 'Enter') { setSearch(searchDraft); setLimit(PAGE_SIZE); } }}
              className={`${inputCls} w-[300px] max-w-full`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Seg label="Quote" value={qf} onChange={resetLimit(setQf)} options={QUOTE_FILTERS} />
            <Seg label="Created" value={per} onChange={resetLimit(setPer)} options={PERIOD_FILTERS} />
          </div>
        </div>

        {/* Table */}
        <div className={`${cardCls} overflow-x-auto`}>
          <div className="min-w-[1160px]">
            <div className={`${GRID} min-h-[40px] border-y border-slate-200 bg-slate-50 text-xs font-bold uppercase tracking-wide text-slate-500`}>
              <div><button type="button" onClick={() => sortBy('date')} className="uppercase hover:text-slate-900">Estimate{arrow('date')}</button></div>
              <div>Client</div>
              <div>Care profile · Service</div>
              <div className="text-right"><button type="button" onClick={() => sortBy('total')} className="uppercase hover:text-slate-900">Total{arrow('total')}</button></div>
              <div className="text-right">Paid</div>
              <div className="text-right"><button type="button" onClick={() => sortBy('rem')} className="uppercase hover:text-slate-900">Remaining{arrow('rem')}</button></div>
              <div>Payment</div>
              <div>Invoice</div>
            </div>

            {loading && !everLoaded ? (
              [0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className={`${GRID} min-h-[66px] border-b border-slate-100 py-2.5`}>
                  {[0, 1, 2, 3, 4, 5, 6, 7].map((c) => <Skeleton key={c} className="h-4 w-4/5" />)}
                </div>
              ))
            ) : filtered.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-6 py-14 text-center text-slate-500">
                <FileText className="h-8 w-8 text-slate-300" />
                <p className="text-sm">{filtersActive ? 'No quotations match these filters.' : 'No quotations have been created yet.'}</p>
                {filtersActive && <button type="button" onClick={clearFilters} className={btnCls('default')}>Clear filters</button>}
              </div>
            ) : (
              visible.map((r) => {
                const meta = PAYMENT_STATUS_META[r.vm.status];
                const qMeta = QUOTE_STATUS_META[r.effective_status] || { label: r.effective_status, tone: 'mute' };
                const tint = selectedId === r.quote_id ? 'bg-blue-50' : r.vm.over ? 'bg-red-50' : 'bg-white hover:bg-slate-50';
                return (
                  <div key={r.quote_id} className={`${GRID} relative min-h-[66px] border-b border-slate-100 py-2.5 text-slate-700 ${tint}`}>
                    <button type="button" aria-label={`Quick view ${r.estimate_number}`} onClick={() => setSelectedId(r.quote_id)} className="absolute inset-0 z-0 h-full w-full cursor-pointer border-0 bg-transparent" />
                    <div className="pointer-events-none relative z-10">
                      <Link to={`/admin/quotations/${r.quote_id}`} className="pointer-events-auto text-sm font-semibold text-slate-900 hover:text-blue-700 hover:underline">{r.estimate_number}</Link>
                      <div className="text-xs text-slate-500">{fmtDate(r.created_at)} · <Pill small tone={qMeta.tone}>{qMeta.label}</Pill></div>
                    </div>
                    <div className="pointer-events-none relative z-10 min-w-0">
                      <div className="truncate font-semibold text-slate-900"><span className="pointer-events-auto"><ClientLink id={r.client_id}>{r.payer_name}</ClientLink></span></div>
                      <div className="text-xs text-slate-500">{formatMobileNumber(r.payer_mobile)}</div>
                    </div>
                    <div className="pointer-events-none relative z-10 min-w-0">
                      <div className="truncate">{r.patient_name || '—'}</div>
                      <div className="truncate text-xs text-slate-500">{r.service_type}</div>
                    </div>
                    <div className="pointer-events-none relative z-10 text-right text-sm tabular-nums">{money(r.vm.total)}</div>
                    <div className="pointer-events-none relative z-10 text-right text-sm tabular-nums">{money(r.vm.paid)}</div>
                    <div className="pointer-events-none relative z-10 text-right text-sm font-semibold tabular-nums text-slate-900">{money(r.vm.rem)}</div>
                    <div className="pointer-events-none relative z-10">
                      <Pill tone={meta.tone}>{meta.label}</Pill>
                      <div className="mt-1.5"><MiniBar status={r.vm.status} pct={r.vm.pct} /></div>
                    </div>
                    <div className="pointer-events-none relative z-10"><Pill tone={r.invoice_code ? 'ok' : 'mute'}>{r.invoice_code ? 'Invoiced' : 'Not invoiced'}</Pill></div>
                  </div>
                );
              })
            )}

            {filtered.length > limit && (
              <div className="border-b border-slate-100 p-3 text-center">
                <button type="button" className={btnCls('ghost', 'sm')} onClick={() => setLimit((n) => n + PAGE_SIZE)}>
                  Show {Math.min(PAGE_SIZE, filtered.length - limit)} more{loading && <Spinner className="ml-1.5 h-3 w-3" />}
                </button>
              </div>
            )}
            <div className="rounded-b-xl bg-slate-50 px-5 py-3 text-[13px] text-slate-500">
              Showing {rows.length} of {filtered.length} quotations
            </div>
          </div>
        </div>
      </div>

      {/* ── Quick view ───────────────────────────────────────────────────────── */}
      {selectedId && (
        <QuickView
          row={selected}
          payments={paymentsFor === selectedId ? payments : []}
          paymentsLoading={paymentsLoading || paymentsFor !== selectedId}
          actions={actions}
          onClose={() => setSelectedId(null)}
          onOpen={() => navigate(`/admin/quotations/${selectedId}`)}
          onRecord={() => setShowPaymentModal(true)}
        />
      )}

      {showPaymentModal && selected && (
        <PaymentAllocationModal
          quoteId={selected.quote_id}
          onClose={() => setShowPaymentModal(false)}
          onRecorded={handlePaymentRecorded}
        />
      )}

      {actions.dialogs}

      <ReceiptSendPopup
        open={showReceiptPopup}
        clientId={receiptTarget?.clientId}
        payerName={receiptTarget?.payerName}
        payerMobile={receiptTarget?.payerMobile}
        onClose={() => {
          setShowReceiptPopup(false);
          if (invoiceTarget) setShowInvoicePopup(true);
        }}
      />
      <InvoiceSendPopup
        open={showInvoicePopup}
        quoteId={invoiceTarget?.quoteId}
        payerName={invoiceTarget?.payerName}
        payerMobile={invoiceTarget?.payerMobile}
        onClose={() => setShowInvoicePopup(false)}
      />
    </AdminLayout>
  );
};

// Read-only summary plus payment actions. Line items are edited on the details page only.
const QuickView = ({ row, payments, paymentsLoading, actions, onClose, onOpen, onRecord }) => {
  const qs = row ? getQuoteStatusInfo(row.quote_status, row.vm.paid) : null;
  return (
  <div className="fixed inset-0 z-50 flex justify-end">
    <button type="button" aria-label="Close quick view" onClick={onClose} className="absolute inset-0 border-0 bg-slate-900/40" />
    <aside className="relative flex h-full w-full max-w-[470px] flex-col bg-white shadow-[-8px_0_30px_rgba(15,23,42,0.2)]">
      {!row ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-slate-500">
          <p>This quotation is no longer in the list.</p>
          <button type="button" className={btnCls('default')} onClick={onClose}>Close</button>
        </div>
      ) : (
        <>
          <div className="flex items-start justify-between border-b border-slate-200 px-[22px] py-4">
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900">{row.estimate_number}</h2>
              <p className="truncate text-[13px] text-slate-500">{row.payer_name} · {row.patient_name || '—'}</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <Pill tone={PAYMENT_STATUS_META[row.vm.status].tone}>{PAYMENT_STATUS_META[row.vm.status].label}</Pill>
                <Pill tone={(QUOTE_STATUS_META[row.effective_status] || {}).tone}>{(QUOTE_STATUS_META[row.effective_status] || {}).label || row.effective_status}</Pill>
                <Pill tone={row.invoice_code ? 'ok' : 'mute'}>{row.invoice_code ? 'Invoiced' : 'Not invoiced'}</Pill>
              </div>
            </div>
            <button type="button" aria-label="Close" onClick={onClose} className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>
          </div>

          <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-[22px] py-[18px]">
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5"><div className={capCls}>Total</div><div className="mt-0.5 text-sm font-bold tabular-nums">{money(row.vm.total)}</div></div>
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5"><div className={capCls}>Paid</div><div className="mt-0.5 text-sm font-bold tabular-nums text-emerald-700">{money(row.vm.paid)}</div></div>
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5"><div className={capCls}>Remaining</div><div className="mt-0.5 text-sm font-bold tabular-nums text-amber-700">{money(row.vm.rem)}</div></div>
            </div>

            <BucketBar buckets={row.vm.buckets} compactLegend />

            {row.vm.over && (
              <div className="rounded-[10px] border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">
                Overpaid by {money(row.vm.overBy)}. Recording more payments is blocked.
              </div>
            )}

            <div>
              <div className={`${capCls} mb-1.5`}>Payments</div>
              {paymentsLoading ? (
                <div className="space-y-2"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-3 w-2/3" /><Skeleton className="h-4 w-1/2" /></div>
              ) : payments.length === 0 ? (
                <p className="text-sm text-slate-500">No payments recorded yet.</p>
              ) : (
                payments.map((p) => (
                  <PaymentCard
                    key={p.id}
                    payment={p}
                    busy={actions.busyKey === `pay:${p.id}`}
                    onVerify={(pay) => actions.askVerify(row, pay)}
                    onReject={(pay) => actions.askReject(row, pay)}
                  />
                ))
              )}
            </div>

            {(qs.canDecide || qs.canReset) && (
              <div>
                <div className={`${capCls} mb-1.5`}>Quotation status</div>
                <div className="flex flex-wrap gap-2">
                  {qs.canDecide && (
                    <>
                      <button type="button" className={btnCls('default', 'sm')} onClick={() => actions.askStatus(row, 'ACCEPTED')}>Mark accepted</button>
                      <button type="button" className={btnCls('dangerGhost', 'sm')} onClick={() => actions.askStatus(row, 'REJECTED')}>Mark rejected</button>
                    </>
                  )}
                  {qs.canReset && <button type="button" className={btnCls('default', 'sm')} onClick={() => actions.askStatus(row, 'SENT')}>Reset to pending</button>}
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <button type="button" className={btnCls('default', 'sm')} disabled={actions.pdfBusy === row.quote_id} onClick={() => actions.downloadPdf(row)}>
                {actions.pdfBusy === row.quote_id ? <Spinner className="h-3 w-3" /> : <Download className="h-3.5 w-3.5" />} Download PDF
              </button>
              <button type="button" className={btnCls('default', 'sm')} disabled={actions.sendBusy === row.quote_id} onClick={() => actions.askWhatsApp(row)}>
                {actions.sendBusy === row.quote_id ? <Spinner className="h-3 w-3" /> : <Send className="h-3.5 w-3.5" />} Resend on WhatsApp
              </button>
            </div>
          </div>

          <div className="flex gap-2.5 border-t border-slate-200 px-[22px] py-3.5">
            <button type="button" className={`${btnCls('default')} flex-1`} onClick={onOpen}><ExternalLink className="h-4 w-4" /> Open full details</button>
            {row.vm.canRecord && (
              <button type="button" className={`${btnCls('primary')} flex-1`} onClick={onRecord}><Plus className="h-4 w-4" /> Record payment</button>
            )}
          </div>
        </>
      )}
    </aside>
  </div>
  );
};

export default QuotationsPage;
