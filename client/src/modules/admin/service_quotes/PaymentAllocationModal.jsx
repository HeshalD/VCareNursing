import { useEffect, useMemo, useState } from 'react';
import { X, Upload, Loader2, BadgeDollarSign, CheckCircle2, Lock, ArrowLeft, ArrowRight, Receipt, Wallet, AlertTriangle, FileText, FileStack, FileCheck2, Trash2, Undo2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import Popup from '../../../components/common/Popup';

const paymentMethodOptions = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];

const money = (value) =>
  `LKR ${parseFloat(value || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const inputCls = 'w-full rounded-lg border border-slate-300 bg-white text-slate-800 placeholder-slate-400 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 transition-colors';

// Sums a product quote's line items — a rental item's own amount plus its
// refundable deposit (deposit_amount is a separate field, not folded into
// amount) both count toward the Products & Rentals bucket's total.
const productLineItemsTotal = (items) => {
  let total = 0;
  for (const li of items || []) {
    total += parseFloat(li.amount) || 0;
    if (li.rental_billing_type) {
      total += parseFloat(li.deposit_amount) || 0;
    }
  }
  return total;
};

// Registration fee is treated as the first "bucket" any payment against the
// SERVICE quote fills (see paymentTrackingController.recordPayment) — the
// threshold basis is the SERVICE-only paid amount, not the combined
// service+product figure.
const getRegFeeInfo = (servicePaid, lineItems) => {
  const regItem = (lineItems || []).find((li) => li.is_registration_fee);
  if (!regItem) return null;
  const amount = parseFloat(regItem.amount) || 0;
  const paid = parseFloat(servicePaid) || 0;
  return {
    amount,
    remaining: Math.max(amount - paid, 0),
    settled: paid >= amount,
  };
};

// Custom charges (one-off CHARGE lines that aren't the care rate or registration fee) each
// get their own allocation row, keyed `custom:<line_item_id>` in the allocations state.
const CUSTOM_PREFIX = 'custom:';
const customBucketMeta = (item) => ({
  label: item.description,
  hint: 'Custom charge',
  accent: 'text-emerald-700',
});

const BUCKET_META = {
  reg_fee: { label: 'Registration Fee', hint: 'Must be settled first', accent: 'text-violet-700' },
  service: { label: 'Service Charges', hint: 'Remaining care/service charges', accent: 'text-blue-700' },
  products: { label: 'Products & Rentals', hint: 'Purchases, rentals & deposits', accent: 'text-amber-700' },
};

// Lets an admin record ONE payment and allocate it across up to three
// buckets — Registration Fee, Service Charges, Products & Rentals — in a
// single action (see backend paymentTrackingController.recordAllocatedPayment).
// Registration fee is a hard-gated priority bucket: its allocation must
// fully cover whatever's still due on it before the other two buckets can
// receive anything from this same payment, mirroring the waterfall order
// the backend already enforced implicitly. This still fires against two
// separate ledgers under the hood — payment_tracking for the service quote,
// invoices/invoice_payments for the linked PRODUCT quote — as one request.
const PaymentAllocationModal = ({ quoteId, onClose, onRecorded }) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [step, setStep] = useState(1);

  const [estimateNumber, setEstimateNumber] = useState('');
  const [payerName, setPayerName] = useState('');
  const [payerMobile, setPayerMobile] = useState('');
  const [clientId, setClientId] = useState(null);
  const [regFeeInfo, setRegFeeInfo] = useState(null);
  const [serviceOnlyRemaining, setServiceOnlyRemaining] = useState(0);
  const [productsRemaining, setProductsRemaining] = useState(0);
  const [customItems, setCustomItems] = useState([]); // [{ line_item_id, description, amount, paid, remaining }]
  const [combinedRemaining, setCombinedRemaining] = useState(0);
  // Set for a quotation raised on an ongoing booking: { booking_code, arrears, wallet_applied }.
  const [bookingQuote, setBookingQuote] = useState(null);

  const [bankAccounts, setBankAccounts] = useState([]);
  const [amountReceived, setAmountReceived] = useState('');
  const [allocations, setAllocations] = useState({ reg_fee: '', service: '', products: '' });
  // Custom charges the admin has taken off the quotation in Step 2 (e.g. the client
  // collected the patient, so no transport fee). Deleted from the quotation when the
  // payment is submitted (see paymentTrackingController.removeQuoteCustomCharges), so
  // they are never charged or invoiced.
  const [removedItemIds, setRemovedItemIds] = useState([]);
  // Removing charges deletes them (and their invoices) for good, so the admin confirms
  // before the payment that carries the removal is submitted.
  const [confirmRemovalOpen, setConfirmRemovalOpen] = useState(false);

  // Overflow — where to route whatever's left once the three buckets above
  // are maxed out (a client overpaying the quotation is allowed; it just
  // needs a destination).
  const [overflowChoice, setOverflowChoice] = useState(''); // 'WALLET' | 'BOOKING_PAYOFF'
  const [overflowBookingId, setOverflowBookingId] = useState('');
  const [overdueBookings, setOverdueBookings] = useState(null); // null = not fetched yet
  const [overdueBookingsLoading, setOverdueBookingsLoading] = useState(false);

  const [paymentMethod, setPaymentMethod] = useState('BANK_TRANSFER');
  const [paymentDate, setPaymentDate] = useState(todayISO());
  const [bankAccountId, setBankAccountId] = useState('');
  const [chequeNumber, setChequeNumber] = useState('');
  const [chequeDate, setChequeDate] = useState('');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [slipFile, setSlipFile] = useState(null);

  const requiresBankAccount = ['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(paymentMethod);
  const isCheque = paymentMethod === 'CHEQUE';

  // Vendor-linked line items on the companion PRODUCT quote (if any) that
  // haven't been accepted yet — surfaced as part of this same Step 2
  // allocation screen instead of a separate gate, so recording the payment
  // and deciding how to pay the vendor happen in one action. The product quote is
  // accepted at submit time (never on open), with whatever pay-now/leave-unpaid
  // choices were made here — same prompt ProductsPage.jsx shows on its own "Accept &
  // Invoice" button; this is the other place acceptProductQuote can fire from.
  const [productQuoteId, setProductQuoteId] = useState(null);
  const [vendorItems, setVendorItems] = useState([]);
  const [vendorDecisions, setVendorDecisions] = useState({});
  // True while the linked product quote has not been accepted yet. It is accepted when the payment
  // is submitted (never on open), so the admin can still choose to invoice items individually first.
  const [productNeedsAccept, setProductNeedsAccept] = useState(false);

  // Every invoiceable line item across the SERVICE quote and its linked
  // PRODUCT quote (if any) — { line_item_id, quote_id, description, amount,
  // item_type, invoice }. Each row's "Create Invoice" button fires
  // immediately (see invoiceController.generateLineItemInvoice) — this is
  // independent of the payment being recorded/allocated below, purely a
  // documentation action the admin can trigger while reviewing the quote.
  const [lineItems, setLineItems] = useState([]);
  const [creatingInvoiceId, setCreatingInvoiceId] = useState('');
  const [creatingAllInvoices, setCreatingAllInvoices] = useState(false);
  const [generatingCombinedInvoice, setGeneratingCombinedInvoice] = useState(false);
  const [combinedInvoiceResult, setCombinedInvoiceResult] = useState(null);
  const [confirmCombinedOpen, setConfirmCombinedOpen] = useState(false);

  // Fetches the SERVICE quote's own line items (already present on `quote`
  // from getQuoteWithLineItems) plus the linked PRODUCT quote's items, then
  // cross-references both against any invoices already generated for them
  // (see invoiceController.generateLineItemInvoice).
  const loadLineItemsForInvoicing = async (serviceLineItems, pQuoteId) => {
    try {
      let productItems = [];
      if (pQuoteId) {
        const productDetail = await apiClient.getProductQuote(pQuoteId);
        productItems = (productDetail?.data?.line_items || []).map((li) => ({ ...li, quote_id: pQuoteId }));
      }
      // Only product lines (and standalone deposits) are invoiced one by one. Rentals are billed by
      // their rental agreement, care and shift rates through the booking's day-by-day invoicing, the
      // registration fee by its own invoice, and custom charges on a service quotation no longer exist.
      const allItems = productItems.filter((li) => ['PRODUCT', 'DEPOSIT'].includes(li.item_type)
        && !li.rental_billing_type && (parseFloat(li.amount) || 0) > 0);

      const invoiceRes = pQuoteId ? await apiClient.getLineItemInvoices(pQuoteId) : { data: [] };
      const invoiceMap = Object.fromEntries(
        (Array.isArray(invoiceRes?.data) ? invoiceRes.data : []).map((inv) => [inv.line_item_id, inv])
      );

      setLineItems(
        allItems.map((li) => ({
          ...li,
          // A line billed by an older combined invoice shows as invoiced too, without its own number.
          invoice: invoiceMap[li.line_item_id] || (li.billed ? { invoice_code: li.invoice_code || 'Invoiced', pdf_url: null } : null),
        }))
      );
    } catch {
      setLineItems([]);
    }
  };

  const handleCreateLineItemInvoice = async (lineItemId) => {
    setCreatingInvoiceId(lineItemId);
    setError('');
    try {
      const res = await apiClient.createLineItemInvoices(quoteId, [lineItemId]);
      const created = Array.isArray(res?.data) ? res.data[0] : null;
      if (created) {
        setLineItems((prev) => prev.map((li) => (li.line_item_id === lineItemId ? { ...li, invoice: created } : li)));
      } else if ((res?.skipped_line_item_ids || []).includes(lineItemId)) {
        setError('That line is already invoiced, so no new invoice was created.');
      }
    } catch (err) {
      setError(err.message || 'Failed to create invoice');
    } finally {
      setCreatingInvoiceId('');
    }
  };

  // Bulk-creates invoices for every not-yet-invoiced line item currently shown
  // (other charges, products, rentals, deposits — rate lines and the
  // registration fee are already excluded from `lineItems` itself, see
  // loadLineItemsForInvoicing).
  const handleCreateAllInvoices = async () => {
    const uninvoicedIds = visibleLineItems.filter((li) => !li.invoice).map((li) => li.line_item_id);
    if (uninvoicedIds.length === 0) return;
    setCreatingAllInvoices(true);
    setError('');
    try {
      const res = await apiClient.createLineItemInvoices(quoteId, uninvoicedIds);
      const created = Array.isArray(res?.data) ? res.data : [];
      const createdMap = Object.fromEntries(created.map((inv) => [inv.line_item_id, inv]));
      const skippedIds = new Set(res?.skipped_line_item_ids || []);
      setLineItems((prev) => prev.map((li) => (createdMap[li.line_item_id] ? { ...li, invoice: createdMap[li.line_item_id] } : li)));
      if (skippedIds.size > 0) {
        setError('Some lines were already invoiced, so no new invoice was created for them.');
      }
    } catch (err) {
      setError(err.message || 'Failed to create invoices');
    } finally {
      setCreatingAllInvoices(false);
    }
  };

  // Builds (or fetches the already-cached) combined SERVICE+PRODUCT invoice PDF —
  // a no-op until the quote is fully paid (see quoteController.ensureCombinedInvoice).
  const handleGenerateCombinedInvoice = async () => {
    setGeneratingCombinedInvoice(true);
    setError('');
    try {
      const res = await apiClient.generateCombinedInvoice(quoteId);
      if (res?.generated) {
        setCombinedInvoiceResult(res.data);
      } else {
        setError(res?.message || 'Combined invoice could not be generated.');
      }
    } catch (err) {
      setError(err.message || 'Failed to generate combined invoice');
    } finally {
      setGeneratingCombinedInvoice(false);
    }
  };

  const updateVendorDecision = (lineItemId, patch) => {
    setVendorDecisions((prev) => ({ ...prev, [lineItemId]: { ...prev[lineItemId], ...patch } }));
  };

  // Fetches the linked product quote's line items + invoices and either:
  //  - it's already accepted (invoices exist) → just compute the due amount
  //  - it isn't accepted yet and has no vendor-linked items → silently accept
  //    it now (original behavior, unaffected)
  //  - it isn't accepted yet and HAS vendor-linked items → leave it
  //    unaccepted for now and record which items need a decision; handleSubmit
  //    accepts it (with vendor_payments) as the first step of submitting this
  //    same payment, so the due amount shown here is the full product total
  //    (nothing paid/accepted yet).
  const resolveProductBucket = async (pQuoteId, regRemaining, svcOnlyRemaining) => {
    let productsDue = 0;
    let productsWarning = '';
    try {
      // Ground truth for what was quoted — read straight from the product
      // quote's own line items (same source quotation_details.jsx /
      // quotations.jsx use for their Total figure), independent of whether
      // `invoices` rows exist yet. Relying on `invoices` alone previously
      // understated the Products & Rentals bucket whenever the accept-on-open
      // fallback below didn't run (e.g. the quote was already accepted but
      // its invoice rows were fetched before this modal existed).
      const productDetail = await apiClient.getProductQuote(pQuoteId);
      const productLineItems = productDetail?.data?.line_items || [];
      const productsTotal = productLineItemsTotal(productLineItems);

      // Invoices that actually carry money for this quote: everything except leftover duplicate
      // line-item invoices (an individually-invoiced item IS its own ledger once accepted).
      const ledgerInvoices = (res) => (Array.isArray(res?.data) ? res.data : []).filter((i) => !i.is_duplicate);
      const invRes = await apiClient.getProductInvoices({ quote_id: pQuoteId });
      // What has been paid so far across the quotation's product invoices. A fully-PAID invoice counts
      // as fully paid even if it predates the invoice_payments ledger.
      const productsPaid = ledgerInvoices(invRes).reduce(
        (s, i) => s + (i.status === 'PAID' ? (parseFloat(i.amount) || 0) : (parseFloat(i.amount_paid) || 0)),
        0
      );

      // A linked PRODUCT quote only gets its own `invoices` row(s) once
      // someone explicitly accepts it — accept it here (via
      // acceptProductQuote, NOT createInvoiceFromQuote: only that path
      // knows how to create rental_agreements and mark units RENTED —
      // see the EST-1368/BED-003 incident) so the Products & Rentals
      // bucket doesn't silently disappear from this modal.
      if (productLineItems.some((li) => li.billed === false)) {
        // One or more lines have no invoice yet. Accepting creates one invoice per remaining line, so
        // it is deferred to submit time (see handleSubmit) instead of happening as soon as this form
        // opens. That leaves the admin the chance to invoice individual lines first; a line invoiced
        // here is simply left as it is when the rest are accepted.
        const vItems = productLineItems.filter((li) => li.vendor_id && li.billed === false);
        const initialDecisions = {};
        for (const li of vItems) {
          const defaultAmount = parseFloat(li.cost_price_snapshot ?? li.product_cost_price ?? 0) * parseFloat(li.quantity || 1);
          initialDecisions[li.line_item_id] = {
            pay_now: false,
            amount: defaultAmount || 0,
            payment_method: 'CASH',
            bank_account_id: '',
            cheque_number: '',
            cheque_date: '',
          };
        }
        setVendorItems(vItems);
        setVendorDecisions(initialDecisions);
        setProductNeedsAccept(true);
        // The full quoted total is due, less anything already paid on lines that are invoiced.
        const dueNow = Math.max(productsTotal - productsPaid, 0);
        setProductsRemaining(dueNow);
        setCombinedRemaining(regRemaining + svcOnlyRemaining + dueNow);
        setLoading(false);
        return;
      }

      productsDue = Math.max(productsTotal - productsPaid, 0);
    } catch (productErr) {
      // Surfaced instead of silently showing 0 — a failed fetch here
      // (permissions, network, etc.) previously looked identical to
      // "this quote genuinely has no products", which made the bucket
      // vanish from the allocation table with no explanation.
      console.error('Failed to load Products & Rentals bucket:', productErr);
      productsDue = 0;
      productsWarning = `Products & Rentals couldn't be loaded (${productErr.message || 'unknown error'}) — its amount is not included below.`;
    }
    setProductsRemaining(productsDue);
    setCombinedRemaining(regRemaining + svcOnlyRemaining + productsDue);
    if (productsWarning) setError(productsWarning);
    setLoading(false);
  };

  const load = async () => {
    try {
      setLoading(true);
      setError('');
      setVendorItems([]);
      setVendorDecisions({});
      setProductNeedsAccept(false);
      const [quoteRes, progressRes, banksRes] = await Promise.all([
        apiClient.getQuoteWithLineItems(quoteId),
        apiClient.getQuotePaymentProgress(quoteId),
        apiClient.getBankAccounts(),
      ]);
      const quote = quoteRes?.data;
      setEstimateNumber(quote?.estimate_number || '');
      setPayerName(quote?.payer_name || '');
      setPayerMobile(quote?.payer_mobile || '');
      setClientId(quote?.request_client_id || null);
      setBankAccounts(banksRes?.data || []);
      // A combined invoice generated earlier shows its number straight away, the same
      // way line item invoices do, instead of offering to generate it again.
      setCombinedInvoiceResult(
        quote?.invoice_code && quote?.invoice_pdf_url
          ? { invoice_code: quote.invoice_code, invoice_pdf_url: quote.invoice_pdf_url }
          : null
      );

      const serviceRemaining = Math.max(parseFloat(progressRes?.remaining_amount ?? quote?.total_amount ?? 0), 0);
      const walletApplied = parseFloat(progressRes?.wallet_applied) || 0;
      setBookingQuote(progressRes?.booking_quote ? { ...progressRes.booking_quote, wallet_applied: walletApplied } : null);
      // Only money actually received settles the registration fee; wallet money does not.
      const regInfo = getRegFeeInfo((parseFloat(progressRes?.total_paid) || 0) - walletApplied, quote?.line_items);
      setRegFeeInfo(regInfo);
      const customList = Array.isArray(progressRes?.custom_items) ? progressRes.custom_items : [];
      setCustomItems(customList);
      const customRemainingTotal = customList.reduce((sum, c) => sum + (parseFloat(c.remaining) || 0), 0);
      const serviceAndCustomRemaining = Math.max(serviceRemaining - (regInfo?.remaining || 0), 0);
      // The Service Charges row covers what is left after the custom charges, which have their own rows.
      const svcOnly = Math.max(serviceAndCustomRemaining - customRemainingTotal, 0);
      setServiceOnlyRemaining(svcOnly);

      // The linked PRODUCT quote (rentals/purchases/deposits added via the
      // Products & Rentals section) is a SEPARATE quotations row, joined in
      // by getQuoteWithLineItems via quotations.linked_quote_id — if this
      // quote was never given a companion PRODUCT quote (or the join
      // didn't find one), there is nothing to fetch and the bucket is
      // correctly absent, not a bug.
      const pQuoteId = quote?.product_quote_id || null;
      setProductQuoteId(pQuoteId);
      loadLineItemsForInvoicing(quote?.line_items, pQuoteId);
      if (!pQuoteId) {
        setProductsRemaining(0);
        setCombinedRemaining((regInfo?.remaining || 0) + svcOnly + customRemainingTotal);
        setLoading(false);
        return;
      }

      await resolveProductBucket(pQuoteId, regInfo?.remaining || 0, svcOnly + customRemainingTotal);
    } catch (err) {
      setError(err.message || 'Failed to load payment details');
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [quoteId]);

  const regFeeRemaining = regFeeInfo?.remaining || 0;
  const removedItemsFor = (removedIds) => customItems.filter((c) => removedIds.includes(c.line_item_id));
  // Money already paid towards a removed charge stays paid on the quotation (see
  // paymentTrackingController.removeQuoteCustomCharges), so it now counts towards the
  // service charges instead — that much less is due on them.
  const serviceDueFor = (removedIds) => {
    const paidOnRemoved = removedItemsFor(removedIds).reduce((s, c) => s + (parseFloat(c.paid) || 0), 0);
    return Math.max(Math.round((serviceOnlyRemaining - paidOnRemoved) * 100) / 100, 0);
  };
  const buildBuckets = (removedIds) => {
    const list = [];
    if (regFeeInfo && regFeeRemaining > 0) list.push({ key: 'reg_fee', due: regFeeRemaining, label: BUCKET_META.reg_fee.label });
    for (const c of customItems) {
      if (c.remaining > 0.01 && !removedIds.includes(c.line_item_id)) {
        list.push({ key: `${CUSTOM_PREFIX}${c.line_item_id}`, due: c.remaining, label: c.description });
      }
    }
    const serviceDue = serviceDueFor(removedIds);
    if (serviceDue > 0) list.push({ key: 'service', due: serviceDue, label: BUCKET_META.service.label });
    if (productsRemaining > 0) list.push({ key: 'products', due: productsRemaining, label: BUCKET_META.products.label });
    return list;
  };
  const buckets = useMemo(
    () => buildBuckets(removedItemIds),
    [regFeeInfo, regFeeRemaining, customItems, serviceOnlyRemaining, productsRemaining, removedItemIds]
  );
  const serviceDue = serviceDueFor(removedItemIds);
  const removedItems = removedItemsFor(removedItemIds);
  const removedTotal = removedItems.reduce((s, c) => s + (parseFloat(c.amount) || 0), 0);
  const removedPaidTotal = removedItems.reduce((s, c) => s + (parseFloat(c.paid) || 0), 0);
  const invoiceFor = (lineItemId) => lineItems.find((li) => li.line_item_id === lineItemId)?.invoice || null;

  // A removed charge isn't offered for invoicing either.
  const visibleLineItems = lineItems.filter((li) => !removedItemIds.includes(li.line_item_id));

  // Reg fee must be fully covered by this payment's own allocation before
  // the other buckets can take anything — mirrors the backend's own check.
  const regFeeAllocated = parseFloat(allocations.reg_fee) || 0;
  const regFeeGateOpen = regFeeRemaining <= 0.01 || regFeeAllocated >= regFeeRemaining - 0.01;

  const allocatedTotal = Object.values(allocations).reduce(
    (s, v) => s + (parseFloat(v) || 0), 0
  );
  const customAllocatedTotal = Object.entries(allocations)
    .filter(([k]) => k.startsWith(CUSTOM_PREFIX))
    .reduce((s, [, v]) => s + (parseFloat(v) || 0), 0);
  const parsedAmount = parseFloat(amountReceived) || 0;
  const unallocated = Math.round((parsedAmount - allocatedTotal) * 100) / 100;

  // Once every bucket that has anything due has been allocated up to its
  // cap, any amount still unallocated is a genuine overpayment — not a
  // mistake to block — and needs an admin-chosen destination instead.
  const bucketsMaxed = buckets.every((b) => (parseFloat(allocations[b.key]) || 0) >= b.due - 0.01);
  const showOverflow = unallocated > 0.01 && bucketsMaxed;
  const chosenOverdueBooking = (overdueBookings || []).find((b) => b.booking_id === overflowBookingId);

  useEffect(() => {
    if (!showOverflow || !clientId || overdueBookings !== null) return;
    setOverdueBookingsLoading(true);
    apiClient.getClientOverdueBookings(clientId)
      .then((res) => setOverdueBookings(Array.isArray(res?.data) ? res.data : []))
      .catch(() => setOverdueBookings([]))
      .finally(() => setOverdueBookingsLoading(false));
  }, [showOverflow, clientId, overdueBookings]);

  // Waterfall pre-fill when entering Step 2 — reg fee first, then service,
  // then products, up to the entered amount. Admin can still hand-edit any
  // row afterward as long as the totals reconcile. Anything beyond what the
  // three buckets can take is left unallocated for the overflow step below.
  const prefillAllocations = (amount, bucketList = buckets) => {
    let remaining = amount;
    const next = { reg_fee: '', service: '', products: '' };
    for (const c of customItems) next[`${CUSTOM_PREFIX}${c.line_item_id}`] = '';
    for (const bucket of bucketList) {
      if (remaining <= 0.005) break;
      const take = Math.min(remaining, bucket.due);
      next[bucket.key] = take > 0 ? String(take) : '';
      remaining -= take;
    }
    setAllocations(next);
  };

  const validateStep1 = () => {
    if (!parsedAmount || parsedAmount <= 0) return 'Enter the amount received';
    if (!paymentDate) return 'Enter the payment date';
    if (requiresBankAccount && !bankAccountId) return 'Please select a bank account';
    if (isCheque && (!chequeNumber || !chequeDate)) return 'Cheque number and date are required';
    return '';
  };

  const goToStep2 = () => {
    const err = validateStep1();
    if (err) { setError(err); return; }
    setError('');
    setOverflowChoice('');
    setOverflowBookingId('');
    setOverdueBookings(null);
    prefillAllocations(parsedAmount);
    setStep(2);
  };

  const handleAllocationChange = (key, value) => {
    setAllocations((prev) => ({ ...prev, [key]: value }));
  };

  // Removing (or restoring) a charge changes what's due, so the payment is spread again
  // over what's left — e.g. 24,000 paid against 24,000 service + 1,000 transport moves
  // the 1,000 off transport and back onto the service charges once transport is removed.
  const toggleRemoveCustomItem = (lineItemId) => {
    const next = removedItemIds.includes(lineItemId)
      ? removedItemIds.filter((id) => id !== lineItemId)
      : [...removedItemIds, lineItemId];
    setRemovedItemIds(next);
    setOverflowChoice('');
    setOverflowBookingId('');
    prefillAllocations(parsedAmount, buildBuckets(next));
  };

  const validateStep2 = () => {
    for (const bucket of buckets) {
      const val = parseFloat(allocations[bucket.key]) || 0;
      if (val > bucket.due + 0.01) return `${bucket.label} allocation exceeds its due amount`;
      if (val < 0) return 'Allocations cannot be negative';
    }
    if (!regFeeGateOpen && ((parseFloat(allocations.service) || 0) > 0 || (parseFloat(allocations.products) || 0) > 0 || customAllocatedTotal > 0)) {
      return 'Registration fee must be fully allocated before allocating to other charges';
    }
    if (unallocated < -0.01) return 'Allocated amount exceeds the payment amount';
    if (unallocated > 0.01) {
      if (!bucketsMaxed) return `${money(unallocated)} is still unallocated`;
      if (!overflowChoice) return `This payment exceeds what's due by ${money(unallocated)} — choose what to do with the extra`;
      if (overflowChoice === 'BOOKING_PAYOFF') {
        if (!overflowBookingId) return 'Select a booking to pay off with the extra amount';
        if (chosenOverdueBooking && unallocated > chosenOverdueBooking.overdue_amount + 0.01) {
          return `The extra (${money(unallocated)}) exceeds that booking's overdue amount (${money(chosenOverdueBooking.overdue_amount)})`;
        }
      }
    }
    return '';
  };

  // Validates the pay-now decisions for vendor-linked product items (if any
  // are pending — see resolveProductBucket). Independent of validateStep2's
  // allocation math: this is about how the company pays an outside vendor,
  // not how much of the client's payment covers which bucket.
  const validateVendorDecisions = () => {
    for (const li of vendorItems) {
      const d = vendorDecisions[li.line_item_id];
      if (!d?.pay_now) continue;
      if (['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(d.payment_method) && !d.bank_account_id) {
        return `Select a bank account to pay vendor for "${li.description}"`;
      }
      if (d.payment_method === 'CHEQUE' && (!d.cheque_number || !d.cheque_date)) {
        return `Cheque number and date are required to pay vendor for "${li.description}"`;
      }
    }
    return '';
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const err = validateStep2() || validateVendorDecisions();
    if (err) { setError(err); return; }
    setError('');

    // Nudge staff to create the combined invoice before finishing the allocation.
    if (!bookingQuote && !combinedInvoiceResult) {
      setConfirmCombinedOpen(true);
      return;
    }
    await continueSubmit();
  };

  const continueSubmit = async () => {
    if (removedItemIds.length > 0) {
      setConfirmRemovalOpen(true);
      return;
    }
    await submitPayment();
  };

  // "Skip for now" — carry on recording the payment without a combined invoice.
  const handleSkipCombined = async () => {
    setConfirmCombinedOpen(false);
    await continueSubmit();
  };

  // "Create combined invoice" — generate it, then drop back to the form so the
  // new invoice number is visible before the payment is submitted.
  const handleCreateCombinedFromWarning = async () => {
    setConfirmCombinedOpen(false);
    await handleGenerateCombinedInvoice();
  };

  const submitPayment = async () => {
    setConfirmRemovalOpen(false);
    setSubmitting(true);
    try {
      // The linked PRODUCT quote must exist as `invoices` rows before this
      // payment can allocate anything to the Products & Rentals bucket (see
      // paymentTrackingController's check) — if vendor items were pending a
      // decision, accept it now, bundled into this same submit action, with
      // whatever pay-now/leave-unpaid choices the admin made above.
      if (productNeedsAccept && productQuoteId) {
        try {
          await apiClient.acceptProductQuote(productQuoteId, { vendor_payments: vendorDecisions });
        } catch (acceptErr) {
          // Already accepted (e.g. an earlier attempt got this far before failing further
          // down) — nothing left to do here, carry on and record the payment.
          if (!/already been accepted/i.test(acceptErr.message || '')) throw acceptErr;
        }
        // Accepted now: a retry after a later failure must not try (and fail) to accept again.
        setProductNeedsAccept(false);
        setVendorItems([]);
      }

      const payload = {
        amount_received: parsedAmount,
        allocations: {
          reg_fee: parseFloat(allocations.reg_fee) || 0,
          service: parseFloat(allocations.service) || 0,
          products: parseFloat(allocations.products) || 0,
          custom: Object.fromEntries(
            Object.entries(allocations)
              .filter(([k, v]) => k.startsWith(CUSTOM_PREFIX) && (parseFloat(v) || 0) > 0)
              .map(([k, v]) => [k.slice(CUSTOM_PREFIX.length), parseFloat(v)])
              .filter(([id]) => !removedItemIds.includes(id))
          ),
        },
        removed_line_item_ids: removedItemIds.length > 0 ? removedItemIds : undefined,
        overflow: unallocated > 0.01
          ? (overflowChoice === 'BOOKING_PAYOFF'
            ? { type: 'BOOKING_PAYOFF', booking_id: overflowBookingId }
            : { type: 'WALLET' })
          : undefined,
        payment_method: paymentMethod,
        payment_date: paymentDate || null,
        bank_account_id: bankAccountId || null,
        cheque_number: chequeNumber || null,
        cheque_date: chequeDate || null,
        reference_number: referenceNumber || null,
        notes: notes || null,
      };
      await apiClient.recordAllocatedQuotePayment(quoteId, payload, slipFile);
      onRecorded();
    } catch (err) {
      setError(err.message || 'Failed to record payment');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-lg rounded-xl bg-white border border-slate-200 shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900">Record Payment</h3>
            <p className="text-xs text-slate-400 mt-0.5 truncate">
              {estimateNumber}
              {payerName && <span> &middot; {payerName}</span>}
              {payerMobile && <span className="text-slate-300"> ({formatMobileNumber(payerMobile)})</span>}
            </p>
          </div>
          <button type="button" onClick={onClose} className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper */}
        {!loading && (
          <div className="flex items-center gap-2 px-5 pt-4">
            <StepPip index={1} label="Amount & Method" active={step === 1} done={step > 1} />
            <div className={`h-px flex-1 ${step > 1 ? 'bg-blue-400' : 'bg-slate-200'}`} />
            <StepPip index={2} label="Allocate" active={step === 2} done={false} />
          </div>
        )}

        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : (
          <form onSubmit={step === 2 ? handleSubmit : (e) => e.preventDefault()} className="px-5 py-4 space-y-5">
            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700">{error}</div>
            )}

            {bookingQuote && (
              <div className="rounded-lg border border-violet-200 bg-violet-50 px-3 py-2.5 text-xs text-violet-900 space-y-1">
                <p className="font-semibold">Quotation for booking {bookingQuote.booking_code}</p>
                {bookingQuote.arrears > 0.005 ? (
                  <p className="text-amber-800">
                    {money(bookingQuote.arrears)} is outstanding on this booking. Care money paid now clears that first; only the rest is held for upcoming care.
                  </p>
                ) : (
                  <p>Care money is held for this booking and used as each day is invoiced.</p>
                )}
                {bookingQuote.wallet_applied > 0.005 && <p>{money(bookingQuote.wallet_applied)} has already been applied from the wallet.</p>}
              </div>
            )}

            {step === 1 ? (
              <>
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                    Amount Received
                  </label>
                  <div className="flex items-center gap-2">
                    <span className="text-lg font-semibold text-slate-400">LKR</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      autoFocus
                      value={amountReceived}
                      onChange={(e) => setAmountReceived(e.target.value)}
                      onWheel={(e) => e.target.blur()}
                      placeholder="0.00"
                      className="w-full bg-transparent text-2xl font-semibold text-slate-900 outline-none placeholder-slate-300"
                    />
                  </div>
                  <p className="mt-1.5 text-xs text-slate-400">
                    Balance due: {money(combinedRemaining)}
                    {parsedAmount > combinedRemaining + 0.01 && ' — you\'ll be asked how to apply the extra next'}
                  </p>
                </div>

                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Payment Details</p>
                  <div className="space-y-3">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-slate-500">Payment Date</label>
                      <DateInput value={paymentDate} max={todayISO()} onChange={(e) => setPaymentDate(e.target.value)} className={inputCls} />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-slate-500">Payment Method</label>
                      <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} className={inputCls}>
                        {paymentMethodOptions.map((m) => (
                          <option key={m} value={m}>{m.replace('_', ' ')}</option>
                        ))}
                      </select>
                    </div>

                    {requiresBankAccount && (
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-slate-500">Bank Account</label>
                        <select value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)} className={inputCls}>
                          <option value="">Select bank account</option>
                          {bankAccounts
                            .filter((a) => !(paymentMethod === 'BANK_TRANSFER' && a.is_petty_cash))
                            .map((a) => (
                              <option key={a.account_id} value={a.account_id}>
                                {a.account_nickname} ({a.bank_name || a.account_number})
                              </option>
                            ))}
                        </select>
                      </div>
                    )}

                    {isCheque && (
                      <div className="grid grid-cols-2 gap-2">
                        <input value={chequeNumber} onChange={(e) => setChequeNumber(e.target.value)} placeholder="Cheque number" className={inputCls} />
                        <DateInput value={chequeDate} onChange={(e) => setChequeDate(e.target.value)} className={inputCls} />
                      </div>
                    )}

                    <input
                      value={referenceNumber}
                      onChange={(e) => setReferenceNumber(e.target.value)}
                      placeholder="Reference number (optional)"
                      className={inputCls}
                    />
                  </div>
                </div>

                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Attachment</p>
                  <div className="rounded-lg border border-slate-200 p-3">
                    <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100">
                      <Upload className="h-3.5 w-3.5" /> Choose File
                      <input type="file" accept="image/*,.pdf,.doc,.docx" className="hidden" onChange={(e) => setSlipFile(e.target.files?.[0] || null)} />
                    </label>
                    {slipFile && <p className="mt-1.5 text-xs text-slate-600">{slipFile.name}</p>}
                    {!slipFile && <p className="mt-1.5 text-xs text-slate-400">Payment slip (optional)</p>}
                  </div>
                </div>

                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Notes</p>
                  <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes (optional)" rows={2} className={inputCls} />
                </div>

                <button
                  type="button"
                  onClick={goToStep2}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 transition-colors"
                >
                  Next: Allocate Payment <ArrowRight className="h-4 w-4" />
                </button>
              </>
            ) : (
              <>
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 flex items-center justify-between">
                  <span className="text-xs text-slate-500">Amount to allocate</span>
                  <span className="text-sm font-semibold text-slate-900">{money(parsedAmount)}</span>
                </div>

                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Apply Payment To</p>
                  <div className="overflow-hidden rounded-lg border border-slate-200">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200">
                          <th className="text-left px-3 py-2 text-[10px] font-semibold text-slate-400 uppercase tracking-wide">Bucket</th>
                          <th className="text-right px-3 py-2 text-[10px] font-semibold text-slate-400 uppercase tracking-wide">Due</th>
                          <th className="text-right px-3 py-2 text-[10px] font-semibold text-slate-400 uppercase tracking-wide">Allocate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {regFeeInfo && (
                          <BucketRow
                            meta={BUCKET_META.reg_fee}
                            icon={BadgeDollarSign}
                            due={regFeeRemaining}
                            settled={regFeeRemaining <= 0.01}
                            value={allocations.reg_fee}
                            disabled={regFeeRemaining <= 0.01}
                            onChange={(v) => handleAllocationChange('reg_fee', v)}
                          />
                        )}
                        {/* Every custom charge is listed — settled ones too — so any of them can be removed. */}
                        {customItems.map((c) => {
                          const key = `${CUSTOM_PREFIX}${c.line_item_id}`;
                          if (removedItemIds.includes(c.line_item_id)) {
                            return (
                              <RemovedRow
                                key={key}
                                label={c.description}
                                amount={c.amount}
                                paid={c.paid}
                                invoiceCode={invoiceFor(c.line_item_id)?.invoice_code}
                                onUndo={() => toggleRemoveCustomItem(c.line_item_id)}
                              />
                            );
                          }
                          const settled = c.remaining <= 0.01;
                          return (
                            <BucketRow
                              key={key}
                              meta={customBucketMeta(c)}
                              icon={Receipt}
                              due={c.remaining}
                              settled={settled}
                              value={allocations[key] ?? ''}
                              disabled={!settled && !regFeeGateOpen}
                              onChange={(v) => handleAllocationChange(key, v)}
                              onRemove={() => toggleRemoveCustomItem(c.line_item_id)}
                            />
                          );
                        })}
                        {serviceDue > 0 && (
                          <BucketRow
                            meta={BUCKET_META.service}
                            icon={Receipt}
                            due={serviceDue}
                            settled={false}
                            value={allocations.service}
                            disabled={!regFeeGateOpen}
                            onChange={(v) => handleAllocationChange('service', v)}
                          />
                        )}
                        {productsRemaining > 0 && (
                          <BucketRow
                            meta={BUCKET_META.products}
                            icon={Receipt}
                            due={productsRemaining}
                            settled={false}
                            value={allocations.products}
                            disabled={!regFeeGateOpen}
                            onChange={(v) => handleAllocationChange('products', v)}
                          />
                        )}
                      </tbody>
                    </table>
                  </div>
                  {!regFeeGateOpen && (
                    <p className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-700">
                      <Lock className="h-3 w-3" /> Registration fee must be fully allocated before other charges unlock.
                    </p>
                  )}
                  {removedItems.length > 0 && (
                    <p className="mt-2 text-[11px] text-slate-500">
                      {money(removedTotal)} in removed charges will be deleted from the quotation, along with any invoices raised for them, when this payment is submitted.
                      {removedPaidTotal > 0.005 && ` The ${money(removedPaidTotal)} already paid towards them stays on the quotation and now counts towards the service charges.`}
                    </p>
                  )}
                </div>

                {visibleLineItems.length > 0 && (
                  <div>
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Product Invoices</p>
                      {visibleLineItems.some((li) => !li.invoice) && (
                        <button
                          type="button"
                          onClick={handleCreateAllInvoices}
                          disabled={creatingAllInvoices}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {creatingAllInvoices ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileStack className="h-3 w-3" />}
                          {creatingAllInvoices ? 'Creating…' : 'Create All Invoices'}
                        </button>
                      )}
                    </div>
                    <p className="mb-2 text-[11px] text-slate-500">
                      Every product line has its own invoice, which is also its charge on the client's account. Raise one here now, or leave it and the remaining lines are invoiced when this payment is recorded or the booking is created. Care and shift rates are invoiced through the booking, and rentals get their own invoice when accepted, so neither appears here.
                    </p>
                    <div className="divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-200">
                      {visibleLineItems.map((li) => (
                        <div key={li.line_item_id} className="flex items-center justify-between gap-3 px-3 py-2">
                          <div className="min-w-0">
                            <p className="truncate text-xs font-medium text-slate-700">{li.description}</p>
                            <p className="text-[11px] text-slate-400">{money(li.amount)}</p>
                          </div>
                          {li.invoice ? (
                            <a
                              href={li.invoice.pdf_url || undefined}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100"
                            >
                              <CheckCircle2 className="h-3 w-3" /> {li.invoice.invoice_code}
                            </a>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleCreateLineItemInvoice(li.line_item_id)}
                              disabled={creatingInvoiceId === li.line_item_id}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                            >
                              {creatingInvoiceId === li.line_item_id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <FileText className="h-3 w-3" />
                              )}
                              {creatingInvoiceId === li.line_item_id ? 'Creating…' : 'Create Invoice'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {!bookingQuote && (
                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Combined Invoice</p>
                  <p className="mb-2 text-[11px] text-slate-500">
                    Builds the single merged Service + Products invoice PDF for this quote. It can be generated at any time, even before payment is complete — once generated, the same invoice number and PDF are reused.
                  </p>
                  {combinedInvoiceResult ? (
                    <a
                      href={combinedInvoiceResult.invoice_pdf_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100"
                    >
                      <CheckCircle2 className="h-3 w-3" /> {combinedInvoiceResult.invoice_code}
                    </a>
                  ) : (
                    <button
                      type="button"
                      onClick={handleGenerateCombinedInvoice}
                      disabled={generatingCombinedInvoice}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {generatingCombinedInvoice ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileCheck2 className="h-3 w-3" />}
                      {generatingCombinedInvoice ? 'Generating…' : 'Generate Combined Invoice'}
                    </button>
                  )}
                </div>
                )}

                {vendorItems.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Vendor Payments</p>
                    <p className="mb-2 text-[11px] text-slate-500">
                      Some Products &amp; Rentals items are sourced from a vendor. Decide how to settle each one — this is separate from the client's payment above and will be submitted together with it.
                    </p>
                    <div className="space-y-2">
                      {vendorItems.map((li) => {
                        const d = vendorDecisions[li.line_item_id] || {};
                        return (
                          <div key={li.line_item_id} className="rounded-lg border border-slate-200 p-2.5 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-xs font-medium text-slate-800">{li.description}</p>
                              <span className="shrink-0 text-[11px] text-slate-400">Vendor: {li.vendor_name}</span>
                            </div>

                            <div className="flex items-center gap-2">
                              <label className="text-[11px] font-medium text-slate-500">Amount owed</label>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={d.amount}
                                onChange={(e) => updateVendorDecision(li.line_item_id, { amount: e.target.value })}
                                onWheel={(e) => e.target.blur()}
                                className="w-28 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-blue-500"
                              />
                            </div>

                            <div className="flex gap-1.5">
                              <button
                                type="button"
                                onClick={() => updateVendorDecision(li.line_item_id, { pay_now: false })}
                                className={`flex-1 rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${
                                  !d.pay_now ? 'border-amber-300 bg-amber-50 text-amber-700' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                                }`}
                              >
                                Leave Unpaid
                              </button>
                              <button
                                type="button"
                                onClick={() => updateVendorDecision(li.line_item_id, { pay_now: true })}
                                className={`flex-1 rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${
                                  d.pay_now ? 'border-emerald-300 bg-emerald-50 text-emerald-700' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                                }`}
                              >
                                Pay Now
                              </button>
                            </div>

                            {d.pay_now && (
                              <div className="space-y-1.5 border-t border-slate-100 pt-2">
                                <select
                                  value={d.payment_method}
                                  onChange={(e) => updateVendorDecision(li.line_item_id, { payment_method: e.target.value })}
                                  className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-blue-500"
                                >
                                  {paymentMethodOptions.map((m) => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}
                                </select>

                                {['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(d.payment_method) && (
                                  <select
                                    value={d.bank_account_id}
                                    onChange={(e) => updateVendorDecision(li.line_item_id, { bank_account_id: e.target.value })}
                                    className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-blue-500"
                                  >
                                    <option value="">Select bank account…</option>
                                    {bankAccounts
                                      .filter((b) => !(d.payment_method === 'BANK_TRANSFER' && b.is_petty_cash))
                                      .map((b) => (
                                        <option key={b.account_id} value={b.account_id}>{b.account_nickname} — {b.bank_name}</option>
                                      ))}
                                  </select>
                                )}

                                {d.payment_method === 'CHEQUE' && (
                                  <div className="grid grid-cols-2 gap-1.5">
                                    <input
                                      type="text"
                                      placeholder="Cheque number"
                                      value={d.cheque_number}
                                      onChange={(e) => updateVendorDecision(li.line_item_id, { cheque_number: e.target.value })}
                                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-blue-500"
                                    />
                                    <DateInput
                                      value={d.cheque_date}
                                      onChange={(e) => updateVendorDecision(li.line_item_id, { cheque_date: e.target.value })}
                                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:border-blue-500"
                                    />
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className={`rounded-lg border px-3 py-2.5 flex items-center justify-between ${Math.abs(unallocated) <= 0.01 ? 'border-emerald-200 bg-emerald-50' : 'border-amber-200 bg-amber-50'}`}>
                  <span className={`text-xs font-medium ${Math.abs(unallocated) <= 0.01 ? 'text-emerald-800' : 'text-amber-800'}`}>
                    {Math.abs(unallocated) <= 0.01 ? (
                      <span className="flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5" /> Fully allocated</span>
                    ) : !bucketsMaxed ? (
                      `Unallocated: ${money(unallocated)}`
                    ) : (
                      `Overpayment: ${money(unallocated)} more than what's due`
                    )}
                  </span>
                </div>

                {showOverflow && (
                  <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-3">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-blue-900">
                      <AlertTriangle className="h-3.5 w-3.5" /> This payment exceeds what&apos;s due on this quotation
                    </p>
                    <p className="mt-1 text-[11px] text-blue-700">
                      Choose what to do with the extra {money(unallocated)}.
                    </p>

                    <div className="mt-2.5 space-y-2">
                      <label className="flex items-start gap-2 rounded-md border border-slate-200 bg-white p-2.5 cursor-pointer has-[:checked]:border-blue-400 has-[:checked]:bg-blue-50">
                        <input
                          type="radio"
                          name="overflow-choice"
                          className="mt-0.5"
                          checked={overflowChoice === 'WALLET'}
                          onChange={() => setOverflowChoice('WALLET')}
                        />
                        <span className="flex items-start gap-2 text-xs">
                          <Wallet className="h-3.5 w-3.5 mt-0.5 text-blue-600 shrink-0" />
                          <span>
                            <span className="font-medium text-slate-800">Add to client&apos;s wallet</span>
                            <span className="block text-[11px] text-slate-500">Credited as wallet balance, usable against future charges.</span>
                          </span>
                        </span>
                      </label>

                      <label className={`flex items-start gap-2 rounded-md border border-slate-200 bg-white p-2.5 ${overdueBookingsLoading || (overdueBookings && overdueBookings.length === 0) ? 'opacity-50' : 'cursor-pointer'} has-[:checked]:border-blue-400 has-[:checked]:bg-blue-50`}>
                        <input
                          type="radio"
                          name="overflow-choice"
                          className="mt-0.5"
                          disabled={overdueBookingsLoading || (overdueBookings && overdueBookings.length === 0)}
                          checked={overflowChoice === 'BOOKING_PAYOFF'}
                          onChange={() => setOverflowChoice('BOOKING_PAYOFF')}
                        />
                        <span className="flex-1 text-xs">
                          <span className="font-medium text-slate-800">Pay off an overdue booking</span>
                          {overdueBookingsLoading ? (
                            <span className="block text-[11px] text-slate-400">Checking for overdue bookings…</span>
                          ) : overdueBookings && overdueBookings.length === 0 ? (
                            <span className="block text-[11px] text-slate-400">This client has no overdue bookings.</span>
                          ) : (
                            <span className="block text-[11px] text-slate-500">Applies the extra toward a booking&apos;s outstanding balance.</span>
                          )}

                          {overflowChoice === 'BOOKING_PAYOFF' && overdueBookings && overdueBookings.length > 0 && (
                            <select
                              value={overflowBookingId}
                              onChange={(e) => setOverflowBookingId(e.target.value)}
                              className="mt-1.5 w-full rounded-md border border-slate-300 px-2 py-1 text-xs outline-none focus:border-blue-500"
                            >
                              <option value="">Select a booking</option>
                              {overdueBookings.map((b) => (
                                <option key={b.booking_id} value={b.booking_id}>
                                  {b.booking_code} — overdue {money(b.overdue_amount)}
                                </option>
                              ))}
                            </select>
                          )}
                        </span>
                      </label>
                    </div>
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50 transition-colors"
                  >
                    <ArrowLeft className="h-4 w-4" /> Back
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50 transition-colors"
                  >
                    {submitting ? 'Recording…' : 'Submit Payment'}
                  </button>
                </div>
              </>
            )}
          </form>
        )}
      </div>

      <Popup
        isOpen={confirmCombinedOpen}
        onClose={() => setConfirmCombinedOpen(false)}
        variant="warning"
        title="Combined invoice not generated"
        message="The combined invoice has not been generated for this quote yet. Are you sure you want to continue?"
        primaryAction={{ label: 'Create combined invoice', onClick: handleCreateCombinedFromWarning }}
        secondaryAction={{ label: 'Skip for now', onClick: handleSkipCombined }}
      />

      <Popup
        isOpen={confirmRemovalOpen}
        onClose={() => setConfirmRemovalOpen(false)}
        variant="error"
        title={`Delete ${removedItems.length === 1 ? 'this charge' : `${removedItems.length} charges`} permanently?`}
        message={(
          <div className="space-y-2 text-left">
            <p>Recording this payment will permanently delete the following from the quotation. This can&apos;t be undone.</p>
            <ul className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
              {removedItems.map((c) => {
                const inv = invoiceFor(c.line_item_id);
                return (
                  <li key={c.line_item_id}>
                    <span className="font-medium text-slate-800">{c.description}</span> — {money(c.amount)}
                    {c.paid > 0.005 && <span className="text-slate-500"> ({money(c.paid)} paid)</span>}
                    {inv && <span className="text-red-600"> · invoice {inv.invoice_code} deleted</span>}
                  </li>
                );
              })}
            </ul>
            {removedPaidTotal > 0.005 && (
              <p className="text-xs">
                The {money(removedPaidTotal)} already paid towards {removedItems.length === 1 ? 'it' : 'them'} is not refunded — it stays on the quotation and counts towards the remaining service charges.
                {removedPaidTotal > serviceOnlyRemaining + 0.01 && ` ${money(removedPaidTotal - serviceOnlyRemaining)} of it is more than the service charges still due, so the quotation will show as overpaid.`}
              </p>
            )}
          </div>
        )}
        primaryAction={{ label: 'Delete & Record Payment', onClick: submitPayment }}
        secondaryAction={{ label: 'Cancel', onClick: () => setConfirmRemovalOpen(false) }}
      />
    </div>
  );
};

const StepPip = ({ index, label, active, done }) => (
  <div className="flex items-center gap-1.5">
    <span
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
        done ? 'bg-blue-600 text-white' : active ? 'bg-blue-100 text-blue-700 ring-2 ring-blue-500' : 'bg-slate-100 text-slate-400'
      }`}
    >
      {done ? <CheckCircle2 className="h-3 w-3" /> : index}
    </span>
    <span className={`text-xs font-medium ${active ? 'text-slate-800' : 'text-slate-400'}`}>{label}</span>
  </div>
);

const BucketRow = ({ meta, icon: Icon, due, settled, value, disabled, onChange, onRemove }) => (
  <tr className={disabled ? 'bg-slate-50/60' : ''}>
    <td className="px-3 py-2.5">
      <div className={`flex items-center gap-1.5 text-xs font-medium ${meta.accent}`}>
        <Icon className="h-3.5 w-3.5 shrink-0" />
        {meta.label}
        {disabled && <Lock className="h-3 w-3 text-slate-400" />}
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            title="Remove this charge from the quotation"
            className="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-red-50 hover:text-red-600 transition-colors"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <p className="text-[10px] text-slate-400 mt-0.5">{meta.hint}</p>
    </td>
    <td className="px-3 py-2.5 text-right text-xs text-slate-600 align-top">{money(due)}</td>
    <td className="px-3 py-2.5 align-top">
      {settled ? (
        <span className="flex items-center justify-end gap-1 text-[11px] font-medium text-emerald-700">
          <CheckCircle2 className="h-3.5 w-3.5" /> Settled
        </span>
      ) : (
        <input
          type="number"
          min="0"
          step="0.01"
          max={due}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onWheel={(e) => e.target.blur()}
          placeholder="0.00"
          className="w-28 rounded-md border border-slate-300 px-2 py-1 text-right text-sm outline-none focus:border-blue-500 disabled:bg-slate-100 disabled:text-slate-400"
        />
      )}
    </td>
  </tr>
);

const RemovedRow = ({ label, amount, paid, invoiceCode, onUndo }) => (
  <tr className="bg-slate-50/60">
    <td className="px-3 py-2.5">
      <p className="text-xs font-medium text-slate-400 line-through">{label}</p>
      <p className="text-[10px] text-slate-400 mt-0.5">Removed — won&apos;t be charged or invoiced</p>
      {(paid > 0.005 || invoiceCode) && (
        <p className="text-[10px] text-red-500 mt-0.5">
          {[
            paid > 0.005 && `${money(paid)} already paid`,
            invoiceCode && `invoice ${invoiceCode} will be deleted`,
          ].filter(Boolean).join(' · ')}
        </p>
      )}
    </td>
    <td className="px-3 py-2.5 text-right text-xs text-slate-400 line-through align-top">{money(amount)}</td>
    <td className="px-3 py-2.5 text-right align-top">
      <button
        type="button"
        onClick={onUndo}
        className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
      >
        <Undo2 className="h-3 w-3" /> Undo
      </button>
    </td>
  </tr>
);

export default PaymentAllocationModal;
