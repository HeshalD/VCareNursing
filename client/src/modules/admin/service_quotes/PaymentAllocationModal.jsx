import { useEffect, useMemo, useState } from 'react';
import { X, Upload, ArrowLeft, ArrowRight, CheckCircle2, Wallet, Building2, Trash2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import {
  money, Pill, btnCls, inputCls, capCls, Spinner, Skeleton, ConfirmDialog, useToast,
} from './quoteShared';

const paymentMethodOptions = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];
const methodText = (m) => m.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

// Sums a product quote's line items: a rental item's own amount plus its refundable deposit
// (deposit_amount is a separate field, not folded into amount) both count toward Products & Rentals.
const productLineItemsTotal = (items) => {
  let total = 0;
  for (const li of items || []) {
    total += parseFloat(li.amount) || 0;
    if (li.rental_billing_type) total += parseFloat(li.deposit_amount) || 0;
  }
  return total;
};

// Registration fee is the first "bucket" any payment against the SERVICE quote fills (see
// paymentTrackingController.recordPayment); the threshold basis is the SERVICE-only paid amount.
const getRegFeeInfo = (servicePaid, lineItems) => {
  const regItem = (lineItems || []).find((li) => li.is_registration_fee);
  if (!regItem) return null;
  const amount = parseFloat(regItem.amount) || 0;
  const paid = parseFloat(servicePaid) || 0;
  return { amount, remaining: Math.max(amount - paid, 0), settled: paid >= amount };
};

// Custom charges each get their own allocation row, keyed `custom:<line_item_id>`.
const CUSTOM_PREFIX = 'custom:';

const BUCKET_META = {
  reg_fee: { label: 'Registration fee', hint: 'Must be settled first', dot: 'bg-violet-500' },
  service: { label: 'Service charges', hint: 'Remaining care and service charges', dot: 'bg-blue-500' },
  products: { label: 'Products & rentals', hint: 'Purchases, rentals and deposits', dot: 'bg-amber-500' },
};

const r2 = (n) => Math.round(n * 100) / 100;

const Label = ({ children, htmlFor }) => <label htmlFor={htmlFor} className="mb-1 block text-xs font-semibold text-slate-600">{children}</label>;

const Chip = ({ on, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-pressed={on}
    className={`rounded-full border px-3 py-1.5 text-[13px] font-semibold transition-colors ${on ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-100'}`}
  >
    {children}
  </button>
);

const OptionCard = ({ on, disabled, onClick, icon: Icon, title, sub, children }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    aria-pressed={on}
    className={`flex w-full items-start gap-2.5 rounded-[10px] border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${on ? 'border-blue-400 bg-blue-50' : 'border-slate-300 bg-white hover:bg-slate-50'}`}
  >
    <span className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full border-2 ${on ? 'border-blue-600 bg-blue-600 shadow-[inset_0_0_0_2px_#fff]' : 'border-slate-400 bg-white'}`} />
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-900">{Icon && <Icon className="h-3.5 w-3.5 text-slate-500" />}{title}</span>
      {sub && <span className="block text-xs text-slate-500">{sub}</span>}
      {children}
    </span>
  </button>
);

// Bank accounts as selectable cards. Petty cash is hidden for BANK_TRANSFER.
const BankCards = ({ accounts, method, value, onChange }) => {
  const list = accounts.filter((a) => !(method === 'BANK_TRANSFER' && a.is_petty_cash));
  if (list.length === 0) return <p className="text-xs text-slate-500">No bank accounts are available for this method.</p>;
  return (
    <div className="flex flex-col gap-2">
      {list.map((a) => (
        <OptionCard
          key={a.account_id}
          on={value === a.account_id}
          onClick={() => onChange(a.account_id)}
          icon={Building2}
          title={a.account_nickname}
          sub={a.bank_name || a.account_number}
        />
      ))}
    </div>
  );
};

// Lets an admin record ONE payment and allocate it across up to three buckets (Registration Fee,
// Service Charges, Products & Rentals, plus any custom charges) in a single action (see backend
// paymentTrackingController.recordAllocatedPayment). Registration fee is a hard-gated priority
// bucket: its allocation must fully cover whatever is still due on it before the other buckets can
// receive anything from this same payment. This still fires against two separate ledgers under the
// hood (payment_tracking for the service quote, invoices/invoice_payments for the PRODUCT quote)
// as one request.
const PaymentAllocationModal = ({ quoteId, onClose, onRecorded }) => {
  const [toast, toastNode] = useToast();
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
  // Custom charges taken off the quotation in Step 2. Deleted when the payment is submitted (see
  // paymentTrackingController.removeQuoteCustomCharges), so they are never charged or invoiced.
  const [removedItemIds, setRemovedItemIds] = useState([]);
  const [confirmRemovalOpen, setConfirmRemovalOpen] = useState(false);

  // Overflow: where whatever is left goes once every bucket is maxed out.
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

  // Vendor-linked line items on the companion PRODUCT quote that have not been accepted yet. The
  // product quote is accepted at submit time (never on open), with the pay-now / leave-unpaid
  // choices made here.
  const [productQuoteId, setProductQuoteId] = useState(null);
  const [vendorItems, setVendorItems] = useState([]);
  const [vendorDecisions, setVendorDecisions] = useState({});
  const [productNeedsAccept, setProductNeedsAccept] = useState(false);

  // Every invoiceable product line across the linked PRODUCT quote. Each "Create invoice" fires
  // immediately (see invoiceController.generateLineItemInvoice), independent of the payment.
  const [lineItems, setLineItems] = useState([]);
  const [creatingInvoiceId, setCreatingInvoiceId] = useState('');
  const [creatingAllInvoices, setCreatingAllInvoices] = useState(false);
  const [generatingCombinedInvoice, setGeneratingCombinedInvoice] = useState(false);
  const [combinedInvoiceResult, setCombinedInvoiceResult] = useState(null);
  const [confirmCombinedOpen, setConfirmCombinedOpen] = useState(false);

  const loadLineItemsForInvoicing = async (pQuoteId) => {
    try {
      let productItems = [];
      if (pQuoteId) {
        const productDetail = await apiClient.getProductQuote(pQuoteId);
        productItems = (productDetail?.data?.line_items || []).map((li) => ({ ...li, quote_id: pQuoteId }));
      }
      // Only product lines (and standalone deposits) are invoiced one by one. Rentals are billed by
      // their rental agreement, care and shift rates through the booking's day-by-day invoicing, and
      // the registration fee by its own invoice.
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
    try {
      const res = await apiClient.createLineItemInvoices(quoteId, [lineItemId]);
      const created = Array.isArray(res?.data) ? res.data[0] : null;
      if (created) {
        setLineItems((prev) => prev.map((li) => (li.line_item_id === lineItemId ? { ...li, invoice: created } : li)));
        setError('');
        toast(`Invoice ${created.invoice_code} created.`);
      } else if ((res?.skipped_line_item_ids || []).includes(lineItemId)) {
        setError('That line is already invoiced, so no new invoice was created.');
      }
    } catch (err) {
      setError(err.message || 'Failed to create invoice');
    } finally {
      setCreatingInvoiceId('');
    }
  };

  // Bulk-creates invoices for every not-yet-invoiced line item currently shown.
  const handleCreateAllInvoices = async () => {
    const uninvoicedIds = visibleLineItems.filter((li) => !li.invoice).map((li) => li.line_item_id);
    if (uninvoicedIds.length === 0) return;
    setCreatingAllInvoices(true);
    try {
      const res = await apiClient.createLineItemInvoices(quoteId, uninvoicedIds);
      const created = Array.isArray(res?.data) ? res.data : [];
      const createdMap = Object.fromEntries(created.map((inv) => [inv.line_item_id, inv]));
      const skippedIds = new Set(res?.skipped_line_item_ids || []);
      setLineItems((prev) => prev.map((li) => (createdMap[li.line_item_id] ? { ...li, invoice: createdMap[li.line_item_id] } : li)));
      if (skippedIds.size > 0) {
        setError('Some lines were already invoiced, so no new invoice was created for them.');
      } else {
        setError('');
        toast(`${created.length} invoice${created.length === 1 ? '' : 's'} created.`);
      }
    } catch (err) {
      setError(err.message || 'Failed to create invoices');
    } finally {
      setCreatingAllInvoices(false);
    }
  };

  // Builds (or fetches the already-cached) combined SERVICE+PRODUCT invoice PDF.
  const handleGenerateCombinedInvoice = async () => {
    setGeneratingCombinedInvoice(true);
    try {
      const res = await apiClient.generateCombinedInvoice(quoteId);
      if (res?.generated) {
        setCombinedInvoiceResult(res.data);
        setError('');
        toast('Combined invoice generated.');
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

  // Fetches the linked product quote's line items + invoices. If lines have no invoice yet it is
  // left unaccepted (accepting is deferred to handleSubmit, bundled with vendor_payments) and the
  // full product total is shown as due.
  const resolveProductBucket = async (pQuoteId, regRemaining, svcOnlyRemaining) => {
    let productsDue = 0;
    let productsWarning = '';
    try {
      // Ground truth for what was quoted: the product quote's own line items, independent of
      // whether `invoices` rows exist yet.
      const productDetail = await apiClient.getProductQuote(pQuoteId);
      const productLineItems = productDetail?.data?.line_items || [];
      const productsTotal = productLineItemsTotal(productLineItems);

      // Invoices that carry money for this quote: everything except leftover duplicate line-item invoices.
      const ledgerInvoices = (res) => (Array.isArray(res?.data) ? res.data : []).filter((i) => !i.is_duplicate);
      const invRes = await apiClient.getProductInvoices({ quote_id: pQuoteId });
      const productsPaid = ledgerInvoices(invRes).reduce(
        (s, i) => s + (i.status === 'PAID' ? (parseFloat(i.amount) || 0) : (parseFloat(i.amount_paid) || 0)),
        0
      );

      if (productLineItems.some((li) => li.billed === false)) {
        // Accepting creates one invoice per remaining line, so it is deferred to submit time. That
        // leaves the admin the chance to invoice individual lines first.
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
        const dueNow = Math.max(productsTotal - productsPaid, 0);
        setProductsRemaining(dueNow);
        setCombinedRemaining(regRemaining + svcOnlyRemaining + dueNow);
        setLoading(false);
        return;
      }

      productsDue = Math.max(productsTotal - productsPaid, 0);
    } catch (productErr) {
      // Surfaced instead of silently showing 0, which would look like "no products".
      console.error('Failed to load Products & Rentals bucket:', productErr);
      productsDue = 0;
      productsWarning = `Products & Rentals couldn't be loaded (${productErr.message || 'unknown error'}). Its amount is not included below.`;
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

      // The linked PRODUCT quote is a SEPARATE quotations row; if none exists the bucket is simply absent.
      const pQuoteId = quote?.product_quote_id || null;
      setProductQuoteId(pQuoteId);
      loadLineItemsForInvoicing(pQuoteId);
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
  // paymentTrackingController.removeQuoteCustomCharges), so it counts towards service charges instead.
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

  // Reg fee must be fully covered by this payment's own allocation before the other buckets can
  // take anything; mirrors the backend's own check.
  const regFeeAllocated = parseFloat(allocations.reg_fee) || 0;
  const regFeeGateOpen = regFeeRemaining <= 0.01 || regFeeAllocated >= regFeeRemaining - 0.01;

  const allocatedTotal = Object.values(allocations).reduce((s, v) => s + (parseFloat(v) || 0), 0);
  const customAllocatedTotal = Object.entries(allocations)
    .filter(([k]) => k.startsWith(CUSTOM_PREFIX))
    .reduce((s, [, v]) => s + (parseFloat(v) || 0), 0);
  const parsedAmount = parseFloat(amountReceived) || 0;
  const unallocated = r2(parsedAmount - allocatedTotal);

  // Once every bucket with something due is allocated up to its cap, any amount still unallocated
  // is a genuine overpayment and needs an admin-chosen destination.
  const bucketsMaxed = buckets.every((b) => (parseFloat(allocations[b.key]) || 0) >= b.due - 0.01);
  const showOverflow = unallocated > 0.01 && bucketsMaxed;
  const chosenOverdueBooking = (overdueBookings || []).find((b) => b.booking_id === overflowBookingId);
  const noOverdueBookings = !overdueBookingsLoading && overdueBookings !== null && overdueBookings.length === 0;

  useEffect(() => {
    if (!showOverflow || !clientId || overdueBookings !== null) return;
    setOverdueBookingsLoading(true);
    apiClient.getClientOverdueBookings(clientId)
      .then((res) => setOverdueBookings(Array.isArray(res?.data) ? res.data : []))
      .catch(() => setOverdueBookings([]))
      .finally(() => setOverdueBookingsLoading(false));
  }, [showOverflow, clientId, overdueBookings]);

  // Waterfall pre-fill when entering Step 2: reg fee first, then custom, service, products, up to
  // the entered amount. Anything beyond what the buckets can take is left for the overflow step.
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
    if (paymentDate > todayISO()) return 'The payment date can\'t be in the future';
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

  // Puts the most this row can take: min(due, what is still unallocated, ignoring the row's own current value).
  const fillRow = (key, due) => {
    const others = allocatedTotal - (parseFloat(allocations[key]) || 0);
    const take = Math.max(Math.min(due, r2(parsedAmount - others)), 0);
    handleAllocationChange(key, take > 0 ? String(take) : '');
  };

  // Removing (or restoring) a charge changes what's due, so the payment is spread again over what's left.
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
      if (!overflowChoice) return `This payment exceeds what's due by ${money(unallocated)}. Choose what to do with the extra`;
      if (overflowChoice === 'BOOKING_PAYOFF') {
        if (!overflowBookingId) return 'Select a booking to pay off with the extra amount';
        if (chosenOverdueBooking && unallocated > chosenOverdueBooking.overdue_amount + 0.01) {
          return `The extra (${money(unallocated)}) exceeds that booking's overdue amount (${money(chosenOverdueBooking.overdue_amount)})`;
        }
      }
    }
    return '';
  };

  // Validates the pay-now decisions for vendor-linked product items (if any are pending).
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

  // "Skip for now": carry on recording the payment without a combined invoice.
  const handleSkipCombined = async () => {
    setConfirmCombinedOpen(false);
    await continueSubmit();
  };

  // "Create combined invoice": generate it, then drop back to the form so the number is visible.
  const handleCreateCombinedFromWarning = async () => {
    setConfirmCombinedOpen(false);
    await handleGenerateCombinedInvoice();
  };

  const submitPayment = async () => {
    setConfirmRemovalOpen(false);
    setSubmitting(true);
    try {
      // The linked PRODUCT quote must exist as `invoices` rows before this payment can allocate
      // anything to Products & Rentals, so accept it now with the vendor pay-now/leave-unpaid choices.
      if (productNeedsAccept && productQuoteId) {
        try {
          await apiClient.acceptProductQuote(productQuoteId, { vendor_payments: vendorDecisions });
        } catch (acceptErr) {
          // Already accepted (an earlier attempt got this far before failing): carry on.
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

  const chooseMethod = (m) => {
    setPaymentMethod(m);
    // A petty-cash account can't take a bank transfer.
    const acct = bankAccounts.find((a) => a.account_id === bankAccountId);
    if (m === 'BANK_TRANSFER' && acct?.is_petty_cash) setBankAccountId('');
  };

  // ── Step 2 summary numbers ───────────────────────────────────────────────
  const isOver = unallocated > 0.01 && bucketsMaxed;
  const fullyAllocated = Math.abs(unallocated) <= 0.01;
  const leftColor = fullyAllocated ? 'text-emerald-700' : unallocated < -0.01 ? 'text-red-700' : 'text-amber-700';
  const allocPct = parsedAmount > 0 ? Math.min((allocatedTotal / parsedAmount) * 100, 100) : 0;
  const leftMsg = fullyAllocated
    ? 'Fully allocated'
    : unallocated < -0.01 ? 'Allocated more than the payment amount.'
      : isOver ? 'More than what is due. Choose where the extra goes below.'
        : 'Allocate the rest across the charges below.';
  const anyVendorPayNow = vendorItems.length > 0;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/45 p-4">
      {toastNode}
      <div className="flex max-h-[94vh] w-full max-w-[700px] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-[22px] py-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-900">Record payment</h3>
            <p className="mt-0.5 truncate text-[13px] text-slate-500">
              {estimateNumber}
              {payerName && <span> &middot; {payerName}</span>}
              {payerMobile && <span className="text-slate-400"> ({formatMobileNumber(payerMobile)})</span>}
            </p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="shrink-0 rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>
        </div>

        {/* Stepper */}
        {!loading && (
          <div className="flex items-center gap-2.5 border-b border-slate-100 bg-slate-50 px-[22px] py-3">
            <StepPip index={1} label="Amount & method" active={step === 1} done={step > 1} />
            <div className={`h-px flex-1 ${step > 1 ? 'bg-blue-400' : 'bg-slate-300'}`} />
            <StepPip index={2} label="Allocate" active={step === 2} done={false} />
          </div>
        )}

        {loading ? (
          <div className="space-y-4 px-[22px] py-6">
            <Skeleton className="h-28 w-full" />
            <div className="grid grid-cols-2 gap-4"><Skeleton className="h-9" /><Skeleton className="h-9" /></div>
            <Skeleton className="h-9 w-2/3" />
          </div>
        ) : (
          <form onSubmit={step === 2 ? handleSubmit : (e) => e.preventDefault()} className="flex min-h-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto px-[22px] py-[18px]">
              {error && (
                <div role="alert" className="rounded-[10px] border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] text-red-700">{error}</div>
              )}

              {bookingQuote && (
                <div className="space-y-1 rounded-[10px] border border-violet-200 bg-violet-50 px-3 py-2.5 text-xs text-violet-900">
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
                    <label htmlFor="al-amount" className={capCls}>Amount received</label>
                    <div className="mt-1.5 flex items-center gap-2.5">
                      <span className="text-lg font-semibold text-slate-400">LKR</span>
                      <input
                        id="al-amount"
                        type="number"
                        min="0"
                        step="0.01"
                        autoFocus
                        value={amountReceived}
                        onChange={(e) => setAmountReceived(e.target.value)}
                        onWheel={(e) => e.target.blur()}
                        placeholder="0.00"
                        className="min-w-0 flex-1 border-0 bg-transparent text-[28px] font-semibold tabular-nums text-slate-900 outline-none placeholder-slate-300"
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2.5">
                      <div className="text-xs text-slate-500">Balance due <b className="tabular-nums text-slate-900">{money(combinedRemaining)}</b></div>
                      <button type="button" className={btnCls('ghost', 'sm')} disabled={combinedRemaining <= 0.01} onClick={() => setAmountReceived(combinedRemaining.toFixed(2))}>Use full balance</button>
                    </div>
                    {parsedAmount > combinedRemaining + 0.01 && (
                      <p className="mt-1.5 text-xs text-amber-700">This is more than the balance. You will choose where the extra goes in the next step.</p>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                    <div>
                      <Label>Payment date</Label>
                      <DateInput value={paymentDate} max={todayISO()} onChange={(e) => setPaymentDate(e.target.value)} className={inputCls} />
                    </div>
                    <div>
                      <Label htmlFor="al-ref">Reference number</Label>
                      <input id="al-ref" value={referenceNumber} onChange={(e) => setReferenceNumber(e.target.value)} placeholder="Optional" className={inputCls} />
                    </div>
                  </div>

                  <div>
                    <Label>Payment method</Label>
                    <div className="flex flex-wrap gap-2">
                      {paymentMethodOptions.map((m) => <Chip key={m} on={paymentMethod === m} onClick={() => chooseMethod(m)}>{methodText(m)}</Chip>)}
                    </div>
                  </div>

                  {requiresBankAccount && (
                    <div>
                      <Label>Bank account *</Label>
                      <BankCards accounts={bankAccounts} method={paymentMethod} value={bankAccountId} onChange={setBankAccountId} />
                    </div>
                  )}

                  {isCheque && (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                      <div><Label htmlFor="al-chq">Cheque number *</Label><input id="al-chq" value={chequeNumber} onChange={(e) => setChequeNumber(e.target.value)} className={inputCls} /></div>
                      <div><Label>Cheque date *</Label><DateInput value={chequeDate} onChange={(e) => setChequeDate(e.target.value)} className={inputCls} /></div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 items-end gap-x-4 gap-y-3">
                    <div>
                      <Label>Payment slip</Label>
                      <div className="flex items-center gap-2">
                        <label className={`${btnCls('default', 'sm')} cursor-pointer`}>
                          <Upload className="h-3.5 w-3.5" /> {slipFile ? 'Change file' : 'Choose file'}
                          <input type="file" accept="image/*,.pdf,.doc,.docx" className="hidden" onChange={(e) => setSlipFile(e.target.files?.[0] || null)} />
                        </label>
                        <span className="min-w-0 truncate text-xs text-slate-500">{slipFile ? slipFile.name : 'Optional'}</span>
                      </div>
                    </div>
                    <div><Label htmlFor="al-notes">Notes</Label><input id="al-notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" className={inputCls} /></div>
                  </div>

                  <p className="text-xs text-slate-500">Payments recorded here are marked Verified straight away and count towards the quotation immediately.</p>
                </>
              ) : (
                <>
                  {/* Summary strip */}
                  <div className="sticky top-0 z-10 -mt-1 rounded-xl border border-slate-200 bg-white px-4 py-3.5 shadow-sm">
                    <div className="flex flex-wrap gap-7">
                      <div><div className={capCls}>Received</div><div className="text-lg font-bold tabular-nums">{money(parsedAmount)}</div></div>
                      <div><div className={capCls}>Allocated</div><div className="text-lg font-bold tabular-nums text-blue-700">{money(allocatedTotal)}</div></div>
                      <div><div className={capCls}>{isOver ? 'Overpayment' : 'Unallocated'}</div><div className={`text-lg font-bold tabular-nums ${leftColor}`}>{money(Math.abs(unallocated))}</div></div>
                    </div>
                    <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200">
                      <div className={`h-full transition-all ${fullyAllocated ? 'bg-emerald-500' : unallocated < -0.01 ? 'bg-red-500' : 'bg-blue-500'}`} style={{ width: `${allocPct}%` }} />
                    </div>
                    <div className={`mt-2 flex items-center gap-1.5 text-[13px] font-semibold ${leftColor}`}>
                      {fullyAllocated && <CheckCircle2 className="h-3.5 w-3.5" />}{leftMsg}
                    </div>
                  </div>

                  {/* Allocation table */}
                  <div>
                    <div className={`${capCls} mb-2`}>Apply payment to</div>
                    <div className="overflow-hidden rounded-xl border border-slate-200">
                      <div className="grid grid-cols-[minmax(0,1fr)_110px_190px] items-center gap-x-3 border-b border-slate-200 bg-slate-50 px-3.5 py-2 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                        <div>Bucket</div><div className="text-right">Due</div><div className="text-right">Allocate</div>
                      </div>

                      {regFeeInfo && (
                        <BucketRow
                          meta={BUCKET_META.reg_fee}
                          due={regFeeRemaining}
                          settled={regFeeRemaining <= 0.01}
                          value={allocations.reg_fee}
                          onChange={(v) => handleAllocationChange('reg_fee', v)}
                          onFill={() => fillRow('reg_fee', regFeeRemaining)}
                        />
                      )}
                      {/* Every custom charge is listed (settled ones too) so any of them can be removed. */}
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
                            meta={{ label: c.description, hint: 'Custom charge', dot: 'bg-emerald-500' }}
                            due={c.remaining}
                            settled={settled}
                            locked={!settled && !regFeeGateOpen}
                            value={allocations[key] ?? ''}
                            onChange={(v) => handleAllocationChange(key, v)}
                            onFill={() => fillRow(key, c.remaining)}
                            onRemove={() => toggleRemoveCustomItem(c.line_item_id)}
                          />
                        );
                      })}
                      {serviceDue > 0 && (
                        <BucketRow
                          meta={BUCKET_META.service}
                          due={serviceDue}
                          locked={!regFeeGateOpen}
                          value={allocations.service}
                          onChange={(v) => handleAllocationChange('service', v)}
                          onFill={() => fillRow('service', serviceDue)}
                        />
                      )}
                      {productsRemaining > 0 && (
                        <BucketRow
                          meta={BUCKET_META.products}
                          due={productsRemaining}
                          locked={!regFeeGateOpen}
                          value={allocations.products}
                          onChange={(v) => handleAllocationChange('products', v)}
                          onFill={() => fillRow('products', productsRemaining)}
                        />
                      )}
                      {buckets.length === 0 && customItems.length === 0 && !regFeeInfo && (
                        <p className="px-3.5 py-4 text-[13px] text-slate-500">Nothing is due on this quotation.</p>
                      )}
                    </div>
                    {!regFeeGateOpen && (
                      <p className="mt-2 text-xs text-amber-700">The registration fee must be fully allocated before the other charges unlock.</p>
                    )}
                    {removedItems.length > 0 && (
                      <p className="mt-2 text-xs text-slate-500">
                        {money(removedTotal)} in removed charges will be deleted from the quotation, along with any invoices raised for them, when this payment is submitted.
                        {removedPaidTotal > 0.005 && ` The ${money(removedPaidTotal)} already paid towards them stays on the quotation and now counts towards the service charges.`}
                      </p>
                    )}
                  </div>

                  {/* Overpayment */}
                  {showOverflow && (
                    <div className="rounded-xl border border-blue-200 bg-blue-50 p-3.5">
                      <p className="text-[13px] font-bold text-blue-900">This payment is {money(unallocated)} more than what&apos;s due</p>
                      <p className="mt-0.5 text-xs text-blue-700">Choose what to do with the extra.</p>
                      <div className="mt-2.5 flex flex-col gap-2">
                        <OptionCard
                          on={overflowChoice === 'WALLET'}
                          onClick={() => setOverflowChoice('WALLET')}
                          icon={Wallet}
                          title="Add to the client's wallet"
                          sub="Credited as wallet balance for future charges."
                        />
                        <OptionCard
                          on={overflowChoice === 'BOOKING_PAYOFF'}
                          disabled={overdueBookingsLoading || noOverdueBookings}
                          onClick={() => setOverflowChoice('BOOKING_PAYOFF')}
                          title="Pay off an overdue booking"
                          sub={overdueBookingsLoading ? 'Checking for overdue bookings…' : noOverdueBookings ? 'This client has no overdue bookings.' : 'Applies the extra toward a booking\'s outstanding balance.'}
                        />
                        {overflowChoice === 'BOOKING_PAYOFF' && overdueBookings && overdueBookings.length > 0 && (
                          <div className="flex flex-col gap-1.5 pl-3.5">
                            {overdueBookings.map((b) => {
                              const tooMuch = unallocated > b.overdue_amount + 0.01;
                              return (
                                <button
                                  key={b.booking_id}
                                  type="button"
                                  onClick={() => setOverflowBookingId(b.booking_id)}
                                  className={`flex items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-left text-[13px] transition-colors ${overflowBookingId === b.booking_id ? 'border-blue-400 bg-white' : 'border-slate-300 bg-white hover:bg-slate-50'}`}
                                >
                                  <span className="font-semibold text-slate-900">{b.booking_code}</span>
                                  <span className="tabular-nums text-amber-700">Overdue {money(b.overdue_amount)}{tooMuch && <span className="ml-1.5 text-xs text-red-600">(less than the extra)</span>}</span>
                                </button>
                              );
                            })}
                            {chosenOverdueBooking && unallocated > chosenOverdueBooking.overdue_amount + 0.01 && (
                              <p className="text-xs text-red-700">The extra can&apos;t be more than that booking&apos;s overdue amount ({money(chosenOverdueBooking.overdue_amount)}).</p>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Product invoices */}
                  {visibleLineItems.length > 0 && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between gap-2.5">
                        <div className={capCls}>Product invoices</div>
                        {visibleLineItems.some((li) => !li.invoice) && (
                          <button type="button" className={btnCls('default', 'sm')} disabled={creatingAllInvoices} onClick={handleCreateAllInvoices}>
                            {creatingAllInvoices && <Spinner className="h-3 w-3" />} {creatingAllInvoices ? 'Creating…' : 'Create all invoices'}
                          </button>
                        )}
                      </div>
                      <p className="mb-2 text-xs text-slate-500">
                        Each product line has its own invoice, which is also its charge on the client&apos;s account. Raise one now, or leave it and the rest are invoiced when this payment is recorded or the booking is created. Rentals and care rates are invoiced elsewhere, so they are not listed.
                      </p>
                      <div className="overflow-hidden rounded-xl border border-slate-200">
                        {visibleLineItems.map((li) => (
                          <div key={li.line_item_id} className="flex items-center justify-between gap-3 border-b border-slate-100 px-3.5 py-2 last:border-b-0">
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-semibold text-slate-900">{li.description}</p>
                              <p className="text-xs tabular-nums text-slate-500">{money(li.amount)}</p>
                            </div>
                            {li.invoice ? (
                              li.invoice.pdf_url ? (
                                <a href={li.invoice.pdf_url} target="_blank" rel="noreferrer"><Pill small tone="ok">✓ {li.invoice.invoice_code}</Pill></a>
                              ) : (
                                <Pill small tone="ok">✓ {li.invoice.invoice_code}</Pill>
                              )
                            ) : (
                              <button type="button" className={btnCls('default', 'sm')} disabled={creatingInvoiceId === li.line_item_id} onClick={() => handleCreateLineItemInvoice(li.line_item_id)}>
                                {creatingInvoiceId === li.line_item_id && <Spinner className="h-3 w-3" />} {creatingInvoiceId === li.line_item_id ? 'Creating…' : 'Create invoice'}
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Combined invoice (not for booking quotes) */}
                  {!bookingQuote && (
                    <div>
                      <div className={`${capCls} mb-1.5`}>Combined invoice</div>
                      <p className="mb-2 text-xs text-slate-500">One merged service + products invoice PDF for this quotation. It can be generated before payment is complete, and the same number is reused afterwards.</p>
                      {combinedInvoiceResult ? (
                        <a href={combinedInvoiceResult.invoice_pdf_url} target="_blank" rel="noreferrer"><Pill tone="ok">✓ {combinedInvoiceResult.invoice_code}</Pill></a>
                      ) : (
                        <button type="button" className={btnCls('default', 'sm')} disabled={generatingCombinedInvoice} onClick={handleGenerateCombinedInvoice}>
                          {generatingCombinedInvoice && <Spinner className="h-3 w-3" />} {generatingCombinedInvoice ? 'Generating…' : 'Generate combined invoice'}
                        </button>
                      )}
                    </div>
                  )}

                  {/* Vendor payments */}
                  {anyVendorPayNow && (
                    <div>
                      <div className={`${capCls} mb-1.5`}>Vendor payments</div>
                      <p className="mb-2 text-xs text-slate-500">Some products come from a vendor. Decide how to settle each one. This is separate from the client&apos;s payment and is submitted together with it.</p>
                      <div className="flex flex-col gap-2.5">
                        {vendorItems.map((li) => {
                          const d = vendorDecisions[li.line_item_id] || {};
                          return (
                            <div key={li.line_item_id} className="rounded-xl border border-slate-200 px-3.5 py-3">
                              <div className="flex justify-between gap-2.5">
                                <b className="text-[13px] text-slate-900">{li.description}</b>
                                <span className="text-xs text-slate-500">Vendor: {li.vendor_name}</span>
                              </div>
                              <div className="mt-2 flex items-center gap-2.5">
                                <label htmlFor={`vend-${li.line_item_id}`} className="text-xs text-slate-500">Amount owed</label>
                                <input
                                  id={`vend-${li.line_item_id}`}
                                  type="number" min="0" step="0.01"
                                  value={d.amount}
                                  onChange={(e) => updateVendorDecision(li.line_item_id, { amount: e.target.value })}
                                  onWheel={(e) => e.target.blur()}
                                  className={`${inputCls} !h-8 !w-[130px] tabular-nums`}
                                />
                              </div>
                              <div className="mt-2 inline-flex gap-0.5 rounded-[10px] bg-slate-100 p-[3px]">
                                {[[false, 'Leave unpaid'], [true, 'Pay now']].map(([val, text]) => (
                                  <button
                                    key={text}
                                    type="button"
                                    onClick={() => updateVendorDecision(li.line_item_id, { pay_now: val })}
                                    aria-pressed={!!d.pay_now === val}
                                    className={`rounded-lg px-3 py-1.5 text-[13px] font-semibold transition-colors ${!!d.pay_now === val ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                                  >
                                    {text}
                                  </button>
                                ))}
                              </div>
                              {d.pay_now && (
                                <div className="mt-2.5 flex flex-col gap-2 border-t border-slate-100 pt-2.5">
                                  <div className="flex flex-wrap gap-1.5">
                                    {paymentMethodOptions.map((m) => (
                                      <Chip key={m} on={d.payment_method === m} onClick={() => updateVendorDecision(li.line_item_id, { payment_method: m, bank_account_id: m === 'BANK_TRANSFER' ? '' : d.bank_account_id })}>{methodText(m)}</Chip>
                                    ))}
                                  </div>
                                  {['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(d.payment_method) && (
                                    <BankCards accounts={bankAccounts} method={d.payment_method} value={d.bank_account_id} onChange={(id) => updateVendorDecision(li.line_item_id, { bank_account_id: id })} />
                                  )}
                                  {d.payment_method === 'CHEQUE' && (
                                    <div className="grid grid-cols-2 gap-2">
                                      <input className={`${inputCls} !h-8`} placeholder="Cheque number" aria-label="Vendor cheque number" value={d.cheque_number} onChange={(e) => updateVendorDecision(li.line_item_id, { cheque_number: e.target.value })} />
                                      <DateInput className={`${inputCls} !h-8`} value={d.cheque_date} onChange={(e) => updateVendorDecision(li.line_item_id, { cheque_date: e.target.value })} />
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
                </>
              )}
            </div>

            {/* Fixed footer */}
            <div className="flex justify-between gap-2.5 border-t border-slate-200 bg-white px-[22px] py-3.5">
              {step === 1 ? (
                <>
                  <button type="button" className={btnCls('default')} onClick={onClose}>Cancel</button>
                  <button type="button" className={btnCls('primary')} onClick={goToStep2}>Next: allocate payment <ArrowRight className="h-4 w-4" /></button>
                </>
              ) : (
                <>
                  <button type="button" className={btnCls('default')} onClick={() => { setError(''); setStep(1); }}><ArrowLeft className="h-4 w-4" /> Back</button>
                  <button type="submit" disabled={submitting} className={`${btnCls('primary')} max-w-[340px] flex-1`}>
                    {submitting && <Spinner />} {submitting ? 'Recording…' : `Submit payment · ${money(parsedAmount)}`}
                  </button>
                </>
              )}
            </div>
          </form>
        )}
      </div>

      {confirmCombinedOpen && (
        <ConfirmDialog
          title="Combined invoice not generated"
          body="The combined invoice has not been generated for this quote yet. Are you sure you want to continue?"
          okLabel="Create combined invoice"
          cancelLabel="Skip for now"
          onOk={handleCreateCombinedFromWarning}
          onCancel={handleSkipCombined}
          onDismiss={() => setConfirmCombinedOpen(false)}
        />
      )}

      {confirmRemovalOpen && (
        <ConfirmDialog
          title={`Delete ${removedItems.length === 1 ? 'this charge' : `${removedItems.length} charges`} permanently?`}
          tone="danger"
          okLabel="Delete & record payment"
          body="Recording this payment will permanently delete the following from the quotation. This can't be undone."
          onOk={submitPayment}
          onCancel={() => setConfirmRemovalOpen(false)}
        >
          <ul className="mt-2.5 space-y-1 rounded-[10px] border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
            {removedItems.map((c) => {
              const inv = invoiceFor(c.line_item_id);
              return (
                <li key={c.line_item_id}>
                  <span className="font-semibold text-slate-800">{c.description}</span> · {money(c.amount)}
                  {c.paid > 0.005 && <span className="text-slate-500"> ({money(c.paid)} paid)</span>}
                  {inv && <span className="text-red-600"> · invoice {inv.invoice_code} deleted</span>}
                </li>
              );
            })}
          </ul>
          {removedPaidTotal > 0.005 && (
            <p className="mt-2 text-xs text-slate-600">
              The {money(removedPaidTotal)} already paid towards {removedItems.length === 1 ? 'it' : 'them'} is not refunded. It stays on the quotation and counts towards the remaining service charges.
              {removedPaidTotal > serviceOnlyRemaining + 0.01 && ` ${money(removedPaidTotal - serviceOnlyRemaining)} of it is more than the service charges still due, so the quotation will show as overpaid.`}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
};

const StepPip = ({ index, label, active, done }) => (
  <div className="flex items-center gap-2">
    <span
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
        done ? 'bg-blue-600 text-white' : active ? 'bg-blue-100 text-blue-700 ring-2 ring-blue-500' : 'bg-slate-200 text-slate-500'
      }`}
    >
      {done ? <CheckCircle2 className="h-3.5 w-3.5" /> : index}
    </span>
    <span className={`text-[13px] font-semibold ${active ? 'text-slate-900' : 'text-slate-500'}`}>{label}</span>
  </div>
);

const BucketRow = ({ meta, due, settled = false, locked = false, value, onChange, onFill, onRemove }) => (
  <div className={`grid grid-cols-[minmax(0,1fr)_110px_190px] items-center gap-x-3 border-b border-slate-100 px-3.5 py-2.5 last:border-b-0 ${locked ? 'bg-slate-50' : 'bg-white'}`}>
    <div className="min-w-0">
      <div className="flex items-center gap-2 text-[13px] font-semibold text-slate-900">
        <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`} />
        <span className="truncate">{meta.label}</span>
        {locked && <Pill small tone="mute">Locked</Pill>}
      </div>
      <div className="ml-4 text-xs text-slate-500">{meta.hint}</div>
      {onRemove && (
        <button type="button" onClick={onRemove} className={`${btnCls('ghost', 'sm')} ml-2.5 !text-red-700 hover:!bg-red-50`}>
          <Trash2 className="h-3 w-3" /> Remove charge
        </button>
      )}
    </div>
    <div className="text-right text-[13px] tabular-nums text-slate-600">{money(due)}</div>
    <div className="flex items-center justify-end gap-1.5">
      {settled ? (
        <Pill small tone="ok"><CheckCircle2 className="mr-1 h-3 w-3" /> Settled</Pill>
      ) : (
        <>
          <button type="button" className={`${btnCls('ghost', 'sm')} !px-2`} disabled={locked} onClick={onFill}>Fill</button>
          <input
            type="number"
            min="0"
            step="0.01"
            max={due}
            value={value}
            disabled={locked}
            aria-label={`Allocate to ${meta.label}`}
            onChange={(e) => onChange(e.target.value)}
            onWheel={(e) => e.target.blur()}
            placeholder="0.00"
            className={`${inputCls} !h-[34px] !w-24 text-right tabular-nums`}
          />
        </>
      )}
    </div>
  </div>
);

const RemovedRow = ({ label, amount, paid, invoiceCode, onUndo }) => (
  <div className="grid grid-cols-[minmax(0,1fr)_110px_190px] items-center gap-x-3 border-b border-slate-100 bg-slate-50 px-3.5 py-2.5">
    <div>
      <p className="text-[13px] font-semibold text-slate-400 line-through">{label}</p>
      <p className="text-xs text-slate-400">Removed. It won&apos;t be charged or invoiced.</p>
      {(paid > 0.005 || invoiceCode) && (
        <p className="text-xs text-red-500">
          {[paid > 0.005 && `${money(paid)} already paid`, invoiceCode && `invoice ${invoiceCode} will be deleted`].filter(Boolean).join(' · ')}
        </p>
      )}
    </div>
    <div className="text-right text-[13px] tabular-nums text-slate-400 line-through">{money(amount)}</div>
    <div className="text-right"><button type="button" onClick={onUndo} className={btnCls('default', 'sm')}>Undo</button></div>
  </div>
);

export default PaymentAllocationModal;
