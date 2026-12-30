import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import AdminLayout from '../components/AdminLayout';
import { ClientLink, PatientLink } from '../components/EntityLinks';
import QuoteRoutingNotice from '../service_quotes/QuoteRoutingNotice';
import apiClient from '../../../api/api';
import {
  User,
  Phone,
  MapPin,
  FileText,
  Send,
  AlertCircle,
  CheckCircle,
  ArrowLeft,
  Eye,
  Edit3,
  Tag,
  Download,
  RefreshCw,
  Percent,
  Package,
  ShoppingBag,
  BadgeDollarSign,
  CalendarClock,
  Clock3,
  Truck,
} from 'lucide-react';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import LineItemRow from '../service_quotes/LineItemRow';
import RegistrationFeeRow from '../service_quotes/RegistrationFeeRow';
import RateLineItemRow from '../service_quotes/RateLineItemRow';
import ProductLineItemRow from '../service_quotes/ProductLineItemRow';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
const fmt = (n) =>
  Number(n || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const InfoRow = ({ label, value }) => (
  <div>
    <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">{label}</p>
    <p className="mt-0.5 text-sm text-gray-800 font-medium">{value || '—'}</p>
  </div>
);

// ---------------------------------------------------------------------------
// Products & Rentals — a companion PRODUCT-type quotation built alongside the
// service quote (see ensureProductQuoteCreated below). Kept as its own
// item-type ('PRODUCT' | 'RENTAL' | 'DEPOSIT') and its own line-item array,
// separate from the service CHARGE/DISCOUNT items above, since it's sent to
// the client as a second quotation through the existing product-quote
// pipeline (rental agreements, deposits, product invoices) rather than being
// mixed into the booking's daily-invoice flow.
const TRANSPORT_PRODUCT_NAME = 'Transport Charges';

const emptyProductLine = () => ({
  description: '', quantity: 1, unit_price: '', product_id: '', unit_id: '',
  rental_billing_type: 'ONE_TIME', rental_start_date: new Date().toISOString().slice(0, 10),
  rental_end_date: '', deposit_amount: '',
});

const emptyDepositLine = () => ({
  description: 'Refundable Deposit', quantity: 1, unit_price: '', isStandaloneDeposit: true,
});

// Builds the single, unified line-item list the preview (and the actual
// merged PDF — see quoteController.mergeProductQuoteIntoData) shows: service
// charges/discounts followed by product/rental items, with each rental
// item's billing cadence + specific unit folded into its own description and
// its deposit (if any) appended as its own line, exactly like the backend's
// expandProductLineItemsForDisplay.
const buildPreviewItems = (validLineItems, validProductLineItems, rentalUnits, isRentalLine) => {
  const items = validLineItems.map((it) => ({ ...it }));

  for (const it of validProductLineItems) {
    if (it.isStandaloneDeposit) {
      const amount = parseFloat(it.unit_price) || 0;
      items.push({
        item_type: 'DEPOSIT',
        description: it.description,
        quantity: 1,
        unit_price: amount,
        amount,
        isProductItem: true,
      });
      continue;
    }

    const qty = parseFloat(it.quantity) || 1;
    const price = parseFloat(it.unit_price) || 0;
    const amount = qty * price;
    const rental = isRentalLine(it);

    if (rental) {
      const billingLabel = it.rental_billing_type === 'RECURRING' ? 'Billed monthly' : 'One-time, fixed period';
      const unit = rentalUnits.find((u) => u.unit_id === it.unit_id);
      const unitLabel = unit?.unit_code ? ` — Unit ${unit.unit_code}` : '';
      items.push({
        item_type: 'RENTAL',
        description: `${it.description}${unitLabel} (${billingLabel})`,
        quantity: qty,
        unit_price: price,
        amount,
        isProductItem: true,
      });

      const depositAmt = parseFloat(it.deposit_amount) || 0;
      if (depositAmt > 0) {
        items.push({
          item_type: 'DEPOSIT',
          description: `Refundable Deposit for ${it.description} (fully refundable on return)`,
          quantity: 1,
          unit_price: depositAmt,
          amount: depositAmt,
          isProductItem: true,
        });
      }
    } else {
      items.push({
        item_type: 'PRODUCT',
        description: it.description,
        quantity: qty,
        unit_price: price,
        amount,
        isProductItem: true,
      });
    }
  }

  return items;
};

// ---------------------------------------------------------------------------
// Quote Preview Panel
// ---------------------------------------------------------------------------
const QuotePreviewPanel = ({
  serviceRequest,
  previewItems,
  termsConditions,
  onBack,
  onGenerateDownload,
  onGenerateSend,
  onSend,
  onResend,
  loadingAction,
  deliveryState,
  error,
}) => {
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

  // One flat list — service charges/discounts and product/rental/deposit
  // items together, in the same order and shape as the actual merged PDF
  // (see quoteController.mergeProductQuoteIntoData) — so this preview never
  // drifts from what's really sent, and there's a single running total.
  const discountItems  = previewItems.filter(i => i.item_type === 'DISCOUNT');
  const chargeItems    = previewItems.filter(i => i.item_type !== 'DISCOUNT');
  const subtotal        = chargeItems.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);
  const totalDiscounts = discountItems.reduce((s, i) => s + Math.abs(parseFloat(i.amount) || 0), 0);
  const grandTotal     = subtotal - totalDiscounts;
  const busy           = !!loadingAction;

  return (
    <div className="space-y-4">
      <button
        onClick={onBack}
        disabled={busy}
        className="inline-flex items-center gap-1.5 text-[13px] text-gray-500 hover:text-gray-800 transition-colors disabled:opacity-40"
      >
        <Edit3 className="w-3.5 h-3.5" />
        Back to edit
      </button>

      {/* Document */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">

        {/* Header bar */}
        <div className="px-8 py-6 border-b border-gray-100 flex items-start justify-between">
          <div>
            <h1 className="text-base font-semibold text-gray-900">VCare Nursing</h1>
            <p className="text-[12px] text-gray-400 mt-0.5">Professional Home Care Services</p>
          </div>
          <div className="text-right">
            <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">Quotation — Draft</p>
            <p className="text-[12px] text-gray-500 mt-1">{today}</p>
          </div>
        </div>

        {/* Bill-to grid */}
        <div className="px-8 py-5 border-b border-gray-100 grid grid-cols-2 gap-6">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400 mb-1.5">Billed To</p>
            <p className="text-sm font-semibold text-gray-900"><ClientLink id={serviceRequest.client_id}>{serviceRequest.payer_name}</ClientLink></p>
            <p className="text-[12px] text-gray-500 mt-0.5">{formatMobileNumber(serviceRequest.payer_mobile)}</p>
          </div>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400 mb-1.5">Care Recipient</p>
            <p className="text-sm font-semibold text-gray-900"><PatientLink id={serviceRequest.patient_id}>{serviceRequest.patient_name}</PatientLink></p>
            {serviceRequest.patient_age && (
              <p className="text-[12px] text-gray-500 mt-0.5">Age {serviceRequest.patient_age}</p>
            )}
          </div>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400 mb-1.5">Service</p>
            <p className="text-[12px] text-gray-700">{serviceRequest.service_type?.replace(/_/g, ' ')}</p>
            {serviceRequest.service_model && (
              <p className="text-[12px] text-gray-500">{serviceRequest.service_model.replace(/_/g, ' ')}</p>
            )}
          </div>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400 mb-1.5">Location</p>
            <p className="text-[12px] text-gray-700">{serviceRequest.location_address || '—'}</p>
          </div>
        </div>

        {/* Items table */}
        <div className="px-8 py-5">
          <table className="w-full">
            <thead>
              <tr className="border-b border-gray-200">
                <th className="pb-2 text-left text-[11px] font-medium uppercase tracking-wider text-gray-400 w-8">#</th>
                <th className="pb-2 text-left text-[11px] font-medium uppercase tracking-wider text-gray-400">Item &amp; Description</th>
                <th className="pb-2 text-right text-[11px] font-medium uppercase tracking-wider text-gray-400 w-20">Qty</th>
                <th className="pb-2 text-right text-[11px] font-medium uppercase tracking-wider text-gray-400 w-28">Rate</th>
                <th className="pb-2 text-right text-[11px] font-medium uppercase tracking-wider text-gray-400 w-28">Amount</th>
              </tr>
            </thead>
            <tbody>
              {previewItems.map((item, idx) => {
                const isDiscount = item.item_type === 'DISCOUNT';
                const amount     = Math.abs(parseFloat(item.amount) || 0);
                const unitPrice  = parseFloat(item.unit_price) || 0;
                const qty        = parseFloat(item.quantity) || 1;
                return (
                  <tr key={idx} className="border-b border-gray-100">
                    <td className="py-3 text-[12px] text-gray-300">{idx + 1}</td>
                    <td className="py-3">
                      <p className={`text-sm font-medium ${item.isProductItem ? 'text-purple-700' : 'text-gray-800'}`}>{item.description}</p>
                      {isDiscount && <p className="text-[11px] text-gray-400 mt-0.5">Discount</p>}
                    </td>
                    <td className="py-3 text-right text-sm text-gray-600 tabular-nums">{qty}</td>
                    <td className="py-3 text-right text-sm text-gray-600 tabular-nums">{fmt(unitPrice)}</td>
                    <td className={`py-3 text-right text-sm tabular-nums font-medium ${isDiscount ? 'text-gray-500' : item.isProductItem ? 'text-purple-800' : 'text-gray-900'}`}>
                      {isDiscount ? `(${fmt(amount)})` : fmt(amount)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Totals */}
          <div className="mt-4 pt-3 border-t border-gray-100 flex flex-col items-end gap-1.5">
            <div className="flex justify-between w-52 text-[13px] text-gray-600">
              <span>Subtotal</span>
              <span className="tabular-nums">{fmt(subtotal)}</span>
            </div>
            {totalDiscounts > 0 && (
              <div className="flex justify-between w-52 text-[13px] text-gray-500">
                <span>Discounts</span>
                <span className="tabular-nums">({fmt(totalDiscounts)})</span>
              </div>
            )}
            <div className="flex justify-between w-52 text-[14px] font-semibold text-gray-900 border-t border-gray-200 pt-2 mt-1">
              <span>Total</span>
              <span className="tabular-nums">LKR {fmt(grandTotal)}</span>
            </div>
          </div>
        </div>

        {/* Terms */}
        {termsConditions && (
          <div className="px-8 pb-6">
            <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400 mb-1.5">Terms &amp; Conditions</p>
            <p className="text-[12px] text-gray-600 leading-relaxed">{termsConditions}</p>
          </div>
        )}
      </div>

      {/* Error */}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 flex items-center gap-3">
          <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0" />
          <span className="text-[13px] text-red-700">{error}</span>
        </div>
      )}

      {/* Action buttons */}
      {!deliveryState && (
        <div className="flex gap-3">
          <button
            onClick={onGenerateDownload}
            disabled={busy}
            className="flex-1 flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg border border-gray-200 bg-white text-[13px] font-medium text-gray-700 hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loadingAction === 'downloading' ? (
              <><div className="animate-spin rounded-full h-4 w-4 border-b-2 border-gray-500" />Generating…</>
            ) : (
              <><Download className="w-4 h-4" />Generate &amp; Download</>
            )}
          </button>
          <button
            onClick={onGenerateSend}
            disabled={busy}
            className="flex-1 flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-blue-600 text-[13px] font-medium text-white hover:bg-blue-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loadingAction === 'sending' ? (
              <><div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />Sending…</>
            ) : (
              <><Send className="w-4 h-4" />Generate &amp; Send</>
            )}
          </button>
        </div>
      )}

      {deliveryState === 'downloaded' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-[13px] text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-4 py-2.5">
            <CheckCircle className="w-4 h-4 text-gray-500 flex-shrink-0" />
            PDF downloaded successfully.
          </div>
          <button
            onClick={onSend}
            disabled={busy}
            className="w-full flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-blue-600 text-[13px] font-medium text-white hover:bg-blue-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loadingAction === 'sending' ? (
              <><div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />Sending…</>
            ) : (
              <><Send className="w-4 h-4" />Send via WhatsApp</>
            )}
          </button>
        </div>
      )}

      {deliveryState === 'sent' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-[13px] text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-4 py-2.5">
            <CheckCircle className="w-4 h-4 text-gray-500 flex-shrink-0" />
            Quote sent to client via WhatsApp.
          </div>
          <button
            onClick={onResend}
            disabled={busy}
            className="w-full flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg border border-gray-200 bg-white text-[13px] font-medium text-gray-700 hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loadingAction === 'resending' ? (
              <><div className="animate-spin rounded-full h-4 w-4 border-b-2 border-gray-400" />Resending…</>
            ) : (
              <><RefreshCw className="w-4 h-4" />Resend via WhatsApp</>
            )}
          </button>
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
const ModularQuoteBuilder = () => {
  const { requestId } = useParams();
  const navigate = useNavigate();

  const [serviceRequest, setServiceRequest] = useState(null);
  const [clientProfile, setClientProfile]   = useState(null);
  const [routing, setRouting]               = useState(null); // where the quotation will go (see QuoteRoutingNotice)
  const [lineItems, setLineItems]           = useState([]);
  const [termsConditions, setTermsConditions] = useState(
    'The initial estimated amount is non-refundable.'
  );
  const [loading, setLoading]             = useState(true);
  const [error, setError]                 = useState(null);

  // Products & Rentals — companion PRODUCT quotation (see emptyProductLine)
  const [products, setProducts]                 = useState([]);
  const [rentalUnits, setRentalUnits]           = useState([]);
  const [productLineItems, setProductLineItems] = useState([]);
  const [createdProductQuote, setCreatedProductQuote] = useState(null);

  // Registration Fee — see RegistrationFeeRow. Salesperson list load is
  // non-fatal (requires SUPER_ADMIN/COORDINATOR); the picker just stays empty
  // if the current admin can't see it.
  const [salespersons, setSalespersons] = useState([]);

  // Preview / delivery
  const [showPreview, setShowPreview]     = useState(false);
  const [createdQuote, setCreatedQuote]   = useState(null);
  const [loadingAction, setLoadingAction] = useState(null);
  const [deliveryState, setDeliveryState] = useState(null);

  useEffect(() => {
    if (requestId) {
      fetchServiceRequest();
    } else {
      fetchNewLeads();
    }
    apiClient.getProducts().then((res) => setProducts(Array.isArray(res?.data) ? res.data : [])).catch(() => setProducts([]));
    apiClient.getRentalUnits({ status: 'AVAILABLE' }).then((res) => setRentalUnits(Array.isArray(res?.data) ? res.data : [])).catch(() => setRentalUnits([]));
    apiClient.getSalespersons().then((res) => setSalespersons(Array.isArray(res?.data) ? res.data : [])).catch(() => setSalespersons([]));
  }, [requestId]);

  const fetchServiceRequest = async () => {
    try {
      setLoading(true);
      const res = await apiClient.getServiceRequestById(requestId);
      setServiceRequest(res.data);
      apiClient.getQuoteRouting(requestId).then((r) => setRouting(r.data)).catch(() => {});
      if (res.data.client_id) {
        try {
          const cr = await apiClient.getClientProfile(res.data.client_id);
          setClientProfile(cr.data);
        } catch { /* non-critical */ }
      }
    } catch (err) {
      setError(err.message?.includes('404') ? 'Service request not found' : 'Failed to fetch service request');
    } finally {
      setLoading(false);
    }
  };

  const fetchNewLeads = async () => {
    try {
      setLoading(true);
      const res   = await apiClient.getNewLeads();
      const leads = res.data || [];
      if (leads.length === 0) { setError('No new leads found'); return; }
      setServiceRequest(leads[0]);
      navigate(`/admin/modular-quote-builder/${leads[0].request_id}`, { replace: true });
    } catch { setError('Failed to fetch new leads'); }
    finally { setLoading(false); }
  };

  // ── Line item helpers ──────────────────────────────────────────────────────
  // Only DISCOUNT is added free-form; charges come from the dedicated buttons.
  const addItem = (type) =>
    setLineItems(prev => [
      ...prev,
      { item_type: type, description: '', quantity: 1, unit_price: 0, amount: 0, sort_order: prev.length },
    ]);

  const hasRegistrationFeeItem = lineItems.some(i => i.is_registration_fee);
  const registrationFeeAlreadySettled = ['PAID', 'WAIVED'].includes(clientProfile?.reg_fee_status);
  // Priority Membership requests are registration-fee-only leads (the fee line is auto-added).
  const isPriorityMembership = serviceRequest?.service_type === 'PRIORITY_MEMBERSHIP';
  // A guest lead (public form) has no client account yet — it is created when the first payment
  // is recorded — but is by definition unregistered, so the fee must still be quotable.
  // On a running booking the fee can only be quoted to renew an expired registration.
  const canAddRegistrationFee = !hasRegistrationFeeItem && (routing?.kind === 'BOOKING'
    ? clientProfile?.reg_fee_status === 'EXPIRED'
    : !registrationFeeAlreadySettled);

  // Dedicated rate line items — item_subtype is what quoteController reads to
  // populate quotations.daily_rate/per_shift_rate; one of each per quote.
  const isShiftBased = serviceRequest?.service_model === 'SHIFT_BASED';
  const isLiveInModel = serviceRequest?.service_model === 'LIVE_IN';
  // VISITING is a one-time visit, not a recurring stay — it reuses the same RATE_DAILY
  // item_subtype (so quoteController.daily_rate/bookings.daily_rate populate the same
  // way as LIVE_IN), but defaults to a single visit instead of a week of care.
  const isVisitingModel = serviceRequest?.service_model === 'VISITING';
  const isDailyModel = isLiveInModel || isVisitingModel;
  const hasShiftRateItem = lineItems.some(i => i.item_subtype === 'RATE_SHIFT');
  const hasDailyRateItem = lineItems.some(i => i.item_subtype === 'RATE_DAILY');
  const canAddShiftRate = isShiftBased && !hasShiftRateItem && !isPriorityMembership;
  const canAddDailyRate = isDailyModel && !hasDailyRateItem && !isPriorityMembership;

  const addShiftRateItem = () =>
    setLineItems(prev => [
      ...prev,
      { item_type: 'CHARGE', description: 'Shift Rate', quantity: 7, unit_price: '', amount: 0, item_subtype: 'RATE_SHIFT', sort_order: prev.length },
    ]);

  const addDailyRateItem = () =>
    setLineItems(prev => [
      ...prev,
      {
        item_type: 'CHARGE',
        description: isVisitingModel ? 'Visit Fee' : 'Care Rate',
        quantity: isVisitingModel ? 1 : 7,
        unit_price: '',
        amount: 0,
        item_subtype: 'RATE_DAILY',
        sort_order: prev.length,
      },
    ]);

  const addRegistrationFeeItem = () => {
    const amount = parseFloat(clientProfile?.reg_fee_amount) || 10000;
    setLineItems(prev => [
      ...prev,
      {
        item_type: 'CHARGE',
        description: 'Registration Fee',
        quantity: 1,
        unit_price: amount,
        amount,
        is_registration_fee: true,
        salesperson_id: '',
        sort_order: prev.length,
      },
    ]);
  };

  // Priority Membership quotes start with the registration fee line already in place.
  const autoAddedRegFee = useRef(false);
  useEffect(() => {
    if (loading || autoAddedRegFee.current || !isPriorityMembership) return;
    autoAddedRegFee.current = true;
    if (lineItems.length === 0 && !registrationFeeAlreadySettled) addRegistrationFeeItem();
  }, [loading, isPriorityMembership]); // eslint-disable-line react-hooks/exhaustive-deps

  const updateLineItem = (index, updated) => {
    const next = [...lineItems];
    next[index] = updated;
    setLineItems(next);
  };

  const deleteLineItem = (index) =>
    setLineItems(lineItems.filter((_, i) => i !== index).map((it, i) => ({ ...it, sort_order: i })));

  const moveLineItem = (index, dir) => {
    const next   = [...lineItems];
    const target = dir === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= lineItems.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setLineItems(next.map((it, i) => ({ ...it, sort_order: i })));
  };

  // ── Product / Rental line item helpers ─────────────────────────────────────
  const addProductLine = () => setProductLineItems((prev) => [...prev, emptyProductLine()]);

  // Transport is always the catalogue "Transport Charges" product (its price can
  // be changed per quotation), never a free-form charge.
  const transportProduct = products.find((p) => p.system_key === 'TRANSPORT') || products.find((p) => p.name === TRANSPORT_PRODUCT_NAME && p.product_type !== 'RENTAL');
  const addTransportLine = () => {
    if (!transportProduct) return;
    setProductLineItems((prev) => [...prev, {
      ...emptyProductLine(),
      product_id: transportProduct.product_id,
      description: transportProduct.name,
      unit_price: transportProduct.price,
    }]);
  };
  const addDepositLine = () => setProductLineItems((prev) => [...prev, emptyDepositLine()]);

  const updateProductLine = (index, updated) => {
    const next = [...productLineItems];
    next[index] = updated;
    setProductLineItems(next);
  };

  const deleteProductLine = (index) =>
    setProductLineItems(productLineItems.filter((_, i) => i !== index));

  const isRentalLine = (it) => !!products.find((p) => p.product_id === it.product_id && p.product_type === 'RENTAL');

  // ── Derived ────────────────────────────────────────────────────────────────
  const isItemValid = (item) =>
    item.description?.trim() && Math.abs(parseFloat(item.amount) || 0) > 0;

  const validLineItems = lineItems.filter(isItemValid);
  const skippedCount   = lineItems.length - validLineItems.length;

  const charges        = validLineItems.filter(i => i.item_type === 'CHARGE');
  const discounts      = validLineItems.filter(i => i.item_type === 'DISCOUNT');
  const totalCharges   = charges.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);
  const totalDiscounts = discounts.reduce((s, i) => s + Math.abs(parseFloat(i.amount) || 0), 0);
  const grandTotal     = totalCharges - totalDiscounts;

  const validProductLineItems = productLineItems.filter((it) => it.description?.trim() && it.unit_price !== '');
  // A product line must be a catalogue product (standalone refundable deposits excepted).
  const unpickedProductLines = productLineItems.filter((it) => !it.isStandaloneDeposit && !it.product_id).length;
  // Mirrors quoteController.expandProductLineItemsForDisplay: a rental
  // item's own deposit_amount rides along as its own line/total on the
  // merged PDF, same as a standalone deposit line's full amount.
  const productTotal = validProductLineItems.reduce((s, it) => {
    const base = (parseFloat(it.quantity) || 1) * (parseFloat(it.unit_price) || 0);
    const depositExtra = (!it.isStandaloneDeposit && isRentalLine(it)) ? (parseFloat(it.deposit_amount) || 0) : 0;
    return s + base + depositExtra;
  }, 0);
  const combinedTotal = grandTotal + productTotal;

  // ── Preview trigger ────────────────────────────────────────────────────────
  const handlePreviewClick = () => {
    if (validLineItems.length === 0) return;
    if (combinedTotal <= 0) { setError('Quote total must be greater than zero'); return; }
    if (unpickedProductLines > 0) {
      setError('Every product line must be a product picked from the catalogue (e.g. Transport Charges). Remove or fix the free-text line.');
      return;
    }
    for (const it of validProductLineItems) {
      if (isRentalLine(it) && it.rental_billing_type === 'ONE_TIME' && !it.rental_end_date) {
        setError(`End date is required for the one-time rental item "${it.description}"`);
        return;
      }
    }
    setError(null);
    setShowPreview(true);
  };

  // ── Create quote (once) ────────────────────────────────────────────────────
  const ensureQuoteCreated = async () => {
    if (createdQuote) return createdQuote;
    const res = await fetch('/api/quotes/create-modular', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('token')}`,
      },
      body: JSON.stringify({
        request_id: serviceRequest.request_id,
        line_items: validLineItems,
        terms_conditions: termsConditions,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Failed to create quote');
    setCreatedQuote(data.data);
    if (data.routing) setRouting(data.routing);
    return data.data;
  };

  // Companion PRODUCT-type quotation, created via the existing product-quote
  // pipeline (see quoteController.createModularQuotation) rather than mixing
  // rental/product items into the service quote's own line items — this
  // keeps rental-unit locking, deposits and invoicing on the tested path.
  // Returns null when there's nothing to quote (no product/rental items).
  const ensureProductQuoteCreated = async (serviceQuoteId) => {
    if (validProductLineItems.length === 0) return null;
    if (createdProductQuote) return createdProductQuote;
    const res = await apiClient.createProductQuotation({
      client_id: serviceRequest.client_id,
      linked_quote_id: serviceQuoteId,
      line_items: validProductLineItems.map((it) => {
        if (it.isStandaloneDeposit) {
          return { item_type: 'DEPOSIT', description: it.description, quantity: 1, unit_price: parseFloat(it.unit_price) || 0 };
        }
        const rental = isRentalLine(it);
        return {
          item_type: rental ? 'RENTAL' : 'PRODUCT',
          description: it.description,
          quantity: parseFloat(it.quantity) || 1,
          unit_price: parseFloat(it.unit_price) || 0,
          product_id: it.product_id || undefined,
          ...(rental ? {
            unit_id: it.unit_id || undefined,
            rental_billing_type: it.rental_billing_type,
            rental_start_date: it.rental_start_date,
            rental_end_date: it.rental_billing_type === 'ONE_TIME' ? it.rental_end_date : undefined,
            deposit_amount: it.deposit_amount ? parseFloat(it.deposit_amount) : 0,
          } : {}),
        };
      }),
    });
    setCreatedProductQuote(res.data);
    return res.data;
  };

  // ── Action handlers ────────────────────────────────────────────────────────
  // The companion PRODUCT quote (if any) is still created as its own row —
  // acceptProductQuote needs it to create real rental agreements/deposits/
  // invoices later — but its line items are folded into the SERVICE quote's
  // own PDF server-side (see quoteController.mergeProductQuoteIntoData), so
  // the client only ever gets ONE combined document and ONE WhatsApp message.
  const handleGenerateDownload = async () => {
    try {
      setLoadingAction('downloading');
      setError(null);
      const quote = await ensureQuoteCreated();
      const productQuote = await ensureProductQuoteCreated(quote.quote_id);
      const res = await apiClient.generateQuotePdf(quote.quote_id, productQuote?.quote_id);
      const url = res?.pdf_url || res?.data?.pdf_url;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
      setDeliveryState('downloaded');
    } catch (err) { setError(err.message || 'Failed to generate PDF'); }
    finally { setLoadingAction(null); }
  };

  const handleGenerateSend = async () => {
    try {
      setLoadingAction('sending');
      setError(null);
      const quote = await ensureQuoteCreated();
      const productQuote = await ensureProductQuoteCreated(quote.quote_id);
      await apiClient.sendQuotePDF(quote.quote_id, productQuote?.quote_id);
      setDeliveryState('sent');
    } catch (err) { setError(err.message || 'Failed to send quote'); }
    finally { setLoadingAction(null); }
  };

  const handleSend = async () => {
    if (!createdQuote) return;
    try {
      setLoadingAction('sending');
      setError(null);
      await apiClient.sendQuotePDF(createdQuote.quote_id, createdProductQuote?.quote_id);
      setDeliveryState('sent');
    } catch { setError('Failed to send quote'); }
    finally { setLoadingAction(null); }
  };

  const handleResend = async () => {
    if (!createdQuote) return;
    try {
      setLoadingAction('resending');
      setError(null);
      await apiClient.sendQuotePDF(createdQuote.quote_id, createdProductQuote?.quote_id);
    } catch { setError('Failed to resend quote'); }
    finally { setLoadingAction(null); }
  };

  // ── Loading / error screens ────────────────────────────────────────────────
  if (loading) {
    return (
      <AdminLayout title="Quote Builder" subtitle="Loading…">
        <div className="flex items-center justify-center h-64">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600" />
        </div>
      </AdminLayout>
    );
  }

  if (error && !serviceRequest) {
    return (
      <AdminLayout title="Quote Builder" subtitle="Error">
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 flex items-center gap-3">
          <AlertCircle className="w-5 h-5 text-red-500" />
          <span className="text-sm text-red-700">{error}</span>
        </div>
        <button
          onClick={() => navigate('/admin/service-requests')}
          className="mt-4 flex items-center gap-2 text-[13px] text-blue-600 hover:text-blue-800"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Service Requests
        </button>
      </AdminLayout>
    );
  }

  return (
    <AdminLayout
      title="Quote Builder"
      subtitle={serviceRequest ? `For ${serviceRequest.patient_name}` : 'Create Quote'}
    >
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">

        {/* ── LEFT: Service Request Details ── */}
        <div className="xl:col-span-1">
          <div className="rounded-lg border border-gray-200 bg-white sticky top-4 divide-y divide-gray-100">

            {/* Header */}
            <div className="px-5 py-4 flex items-center gap-2.5">
              <FileText className="w-4 h-4 text-gray-400" />
              <h2 className="text-[13px] font-semibold text-gray-900">Service Request</h2>
              {serviceRequest?.service_request_code && (
                <span className="ml-auto text-[11px] font-mono text-gray-400">
                  {serviceRequest.service_request_code}
                </span>
              )}
            </div>

            {/* Payer */}
            <div className="px-5 py-4 space-y-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">Payer</p>
              <div className="grid grid-cols-1 gap-3">
                <InfoRow label="Name"   value={serviceRequest?.payer_name} />
                <InfoRow label="Mobile" value={formatMobileNumber(serviceRequest?.payer_mobile)} />
              </div>
            </div>

            {/* Care recipient */}
            <div className="px-5 py-4 space-y-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">Care Recipient</p>
              <div className="grid grid-cols-2 gap-3">
                <InfoRow label="Name"      value={serviceRequest?.patient_name ? <PatientLink id={serviceRequest.patient_id}>{serviceRequest.patient_name}</PatientLink> : null} />
                <InfoRow label="Age"       value={serviceRequest?.patient_age ? `${serviceRequest.patient_age} yrs` : null} />
                <InfoRow label="Condition" value={serviceRequest?.patient_condition} />
                <InfoRow label="Gender"    value={serviceRequest?.preferred_gender || 'Any'} />
              </div>
            </div>

            {/* Service */}
            <div className="px-5 py-4 space-y-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">Service</p>
              <div className="grid grid-cols-2 gap-3">
                <InfoRow label="Type"  value={serviceRequest?.service_type?.replace(/_/g, ' ')} />
                <InfoRow label="Model" value={serviceRequest?.service_model?.replace(/_/g, ' ')} />
              </div>
            </div>

            {/* Location */}
            <div className="px-5 py-4">
              <InfoRow label="Location" value={serviceRequest?.location_address} />
              {serviceRequest?.hospital_name && <InfoRow label="Hospital" value={serviceRequest.hospital_name} />}
            </div>

            {/* Additional remarks */}
            {serviceRequest?.remarks && (
              <div className="px-5 py-4">
                <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400">Additional Remarks</p>
                <p className="mt-0.5 text-sm text-gray-800 whitespace-pre-wrap">{serviceRequest.remarks}</p>
              </div>
            )}

            {/* Registration status */}
            {clientProfile && (
              <div className="px-5 py-4">
                {clientProfile.is_registration_fee_paid ? (
                  <div className="flex items-center gap-2 text-[12px] text-gray-600">
                    <CheckCircle className="w-3.5 h-3.5 text-gray-400" />
                    Registration fee paid
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-[12px] text-gray-500">
                    <AlertCircle className="w-3.5 h-3.5 text-gray-400" />
                    Registration fee pending
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ── RIGHT: Builder or Preview ── */}
        <div className="xl:col-span-2 space-y-4">
          <QuoteRoutingNotice routing={routing} />

          {showPreview ? (
            <QuotePreviewPanel
              serviceRequest={serviceRequest}
              previewItems={buildPreviewItems(validLineItems, validProductLineItems, rentalUnits, isRentalLine)}
              termsConditions={termsConditions}
              onBack={() => {
                setShowPreview(false);
                setError(null);
                setCreatedQuote(null);
                setCreatedProductQuote(null);
                setDeliveryState(null);
              }}
              onGenerateDownload={handleGenerateDownload}
              onGenerateSend={handleGenerateSend}
              onSend={handleSend}
              onResend={handleResend}
              loadingAction={loadingAction}
              deliveryState={deliveryState}
              error={error}
            />
          ) : (
            <>
              {/* Line items table (Zoho-style). No presets or free-form charges: a quotation
                  is built only from the registration fee, the care/shift rate, discounts and
                  catalogue products (transport is the "Transport Charges" product). */}
              <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">

                {/* Table header row */}
                <div className="border-b border-gray-100">
                  <table className="w-full">
                    <thead>
                      <tr className="bg-gray-50">
                        <th className="py-3 pl-4 w-8" />
                        <th className="py-3 text-left text-[11px] font-medium uppercase tracking-wider text-gray-400 pr-3">
                          Item Details
                        </th>
                        <th className="py-3 text-right text-[11px] font-medium uppercase tracking-wider text-gray-400 pr-3 w-24">
                          Quantity
                        </th>
                        <th className="py-3 text-right text-[11px] font-medium uppercase tracking-wider text-gray-400 pr-3 w-32">
                          Rate
                        </th>
                        <th className="py-3 text-right text-[11px] font-medium uppercase tracking-wider text-gray-400 pr-2 w-32">
                          Amount
                        </th>
                        <th className="py-3 pr-3 w-20" />
                      </tr>
                    </thead>
                    <tbody>
                      {lineItems.length === 0 && productLineItems.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-12 text-center">
                            <p className="text-[13px] text-gray-400">No items added yet</p>
                            <p className="text-[12px] text-gray-300 mt-1">
                              Use the buttons below to add the rate, registration fee, a discount, or a product such as Transport Charges
                            </p>
                          </td>
                        </tr>
                      ) : (
                        <>
                          {lineItems.map((item, index) => (
                            item.is_registration_fee ? (
                              <RegistrationFeeRow
                                key={`svc-${index}`}
                                item={item}
                                index={index}
                                salespersons={salespersons}
                                onUpdate={(updated) => updateLineItem(index, updated)}
                                onDelete={() => deleteLineItem(index)}
                              />
                            ) : item.item_subtype === 'RATE_DAILY' || item.item_subtype === 'RATE_SHIFT' ? (
                              <RateLineItemRow
                                key={`svc-${index}`}
                                item={item}
                                index={index}
                                labelOverride={item.item_subtype === 'RATE_DAILY' && isVisitingModel ? { label: 'Visit Fee', qtyLabel: 'Visits' } : undefined}
                                onUpdate={(updated) => updateLineItem(index, updated)}
                                onDelete={() => deleteLineItem(index)}
                              />
                            ) : (
                              <LineItemRow
                                key={`svc-${index}`}
                                item={item}
                                index={index}
                                isFirst={index === 0}
                                isLast={index === lineItems.length - 1}
                                onUpdate={(updated) => updateLineItem(index, updated)}
                                onDelete={() => deleteLineItem(index)}
                                onMoveUp={() => moveLineItem(index, 'up')}
                                onMoveDown={() => moveLineItem(index, 'down')}
                              />
                            )
                          ))}
                          {/* Products & Rentals — a companion PRODUCT quotation under the
                              hood (see ensureProductQuoteCreated), but shown here as part of
                              the same table since its items get folded into one combined PDF
                              and one WhatsApp message (see quoteController.mergeProductQuoteIntoData). */}
                          {productLineItems.map((item, idx) => (
                            <ProductLineItemRow
                              key={`prod-${idx}`}
                              item={item}
                              index={lineItems.length + idx}
                              products={products}
                              onProductCreated={(np) => setProducts((prev) => [...prev, np])}
                              rentalUnits={rentalUnits}
                              canDelete
                              onUpdate={(updated) => updateProductLine(idx, updated)}
                              onDelete={() => deleteProductLine(idx)}
                            />
                          ))}
                        </>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Add-item row */}
                <div className="px-4 py-3.5 border-b border-gray-100">
                  <div className="flex flex-wrap items-center gap-2">
                    {canAddRegistrationFee && (
                      <button
                        onClick={addRegistrationFeeItem}
                        className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-amber-100 bg-amber-50 text-amber-700 hover:bg-amber-100 transition-colors"
                      >
                        <BadgeDollarSign className="w-3.5 h-3.5" />
                        Registration Fee
                      </button>
                    )}
                    {canAddShiftRate && (
                      <button
                        onClick={addShiftRateItem}
                        className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-indigo-100 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 transition-colors"
                      >
                        <Clock3 className="w-3.5 h-3.5" />
                        Shift Rate
                      </button>
                    )}
                    {canAddDailyRate && (
                      <button
                        onClick={addDailyRateItem}
                        className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-blue-100 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors"
                      >
                        <CalendarClock className="w-3.5 h-3.5" />
                        {isVisitingModel ? 'Visit Fee' : 'Care Rate'}
                      </button>
                    )}
                    <button
                      onClick={() => addItem('DISCOUNT')}
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100 transition-colors"
                    >
                      <Percent className="w-3.5 h-3.5" />
                      Discount
                    </button>
                    {/* Products are available for new leads too: the companion product
                        quotation gets the client attached once the client account is
                        created at the first payment (see quoteController.acceptProductQuote). */}
                    {transportProduct && (
                      <button
                        onClick={addTransportLine}
                        className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-teal-100 bg-teal-50 text-teal-700 hover:bg-teal-100 transition-colors"
                      >
                        <Truck className="w-3.5 h-3.5" />
                        Transport
                      </button>
                    )}
                    <button
                      onClick={addProductLine}
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-purple-100 bg-purple-50 text-purple-700 hover:bg-purple-100 transition-colors"
                    >
                      <ShoppingBag className="w-3.5 h-3.5" />
                      Product / Rental
                    </button>
                    <button
                      onClick={addDepositLine}
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium px-3 py-1.5 rounded-full border border-amber-100 bg-amber-50 text-amber-700 hover:bg-amber-100 transition-colors"
                    >
                      <Package className="w-3.5 h-3.5" />
                      Refundable Deposit
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                    {registrationFeeAlreadySettled && (
                      <span className="text-[11px] text-gray-400">Registration fee already settled for this client</span>
                    )}
                    {unpickedProductLines > 0 && (
                      <span className="text-[11px] text-amber-600">
                        Pick a product from the catalogue for every product line — free-text items aren't allowed
                      </span>
                    )}
                    {skippedCount > 0 && (
                      <span className="text-[11px] text-gray-400 ml-auto">
                        {skippedCount} item{skippedCount > 1 ? 's' : ''} with Rs. 0 will be excluded
                      </span>
                    )}
                  </div>
                </div>

                {/* Totals + Terms */}
                <div className="px-5 py-5 grid grid-cols-2 gap-6">

                  {/* Terms */}
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-wider text-gray-400 mb-1.5">
                      Terms &amp; Conditions
                    </p>
                    <textarea
                      value={termsConditions}
                      onChange={(e) => setTermsConditions(e.target.value)}
                      rows={4}
                      className="w-full text-[13px] text-gray-700 border border-gray-200 rounded-lg px-3 py-2 resize-none focus:outline-none focus:ring-1 focus:ring-blue-500 focus:border-blue-500 placeholder-gray-300"
                      placeholder="Enter terms and conditions…"
                    />
                  </div>

                  {/* Totals */}
                  <div className="flex flex-col justify-end gap-2">
                    <div className="flex justify-between text-[13px] text-gray-600">
                      <span>Subtotal</span>
                      <span className="tabular-nums">{fmt(totalCharges)}</span>
                    </div>
                    {totalDiscounts > 0 && (
                      <div className="flex justify-between text-[13px] text-gray-500">
                        <span>Discounts</span>
                        <span className="tabular-nums">({fmt(totalDiscounts)})</span>
                      </div>
                    )}
                    {productTotal > 0 && (
                      <div className="flex justify-between text-[13px] text-purple-600">
                        <span>Products &amp; Rentals</span>
                        <span className="tabular-nums">{fmt(productTotal)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-[14px] font-semibold text-gray-900 border-t border-gray-200 pt-2 mt-1">
                      <span>Total</span>
                      <span className="tabular-nums">LKR {fmt(combinedTotal)}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Error */}
              {error && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 flex items-center gap-3">
                  <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0" />
                  <span className="text-[13px] text-red-700">{error}</span>
                </div>
              )}

              {/* Preview button */}
              <button
                onClick={handlePreviewClick}
                disabled={validLineItems.length === 0 || combinedTotal <= 0}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-lg bg-blue-600 text-[13px] font-medium text-white hover:bg-blue-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Eye className="w-4 h-4" />
                Preview Quote
              </button>
            </>
          )}
        </div>
      </div>

      {/* Back link */}
      <div className="mt-6">
        <button
          onClick={() => navigate('/admin/service-requests')}
          className="flex items-center gap-2 text-[13px] text-gray-500 hover:text-gray-800 transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Service Requests
        </button>
      </div>
    </AdminLayout>
  );
};

export default ModularQuoteBuilder;
