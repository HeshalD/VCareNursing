import React, { useEffect, useState } from 'react';
import { CheckCircle2, CreditCard, Gauge, Loader2, PackageCheck, Wallet, X } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import Popup from '../../../components/common/Popup';
import PaymentAllocationModal from '../service_quotes/PaymentAllocationModal';

const money = (n) =>
  `LKR ${Number(n || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const buttonCls =
  'inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-semibold disabled:opacity-60';

// Actions for a quotation raised directly on an ongoing booking: take a payment, apply wallet
// money, accept its products and apply its rate to the booking.
const BookingQuoteActions = ({ clientId, quote, onChanged }) => {
  const { hasPermission } = useAdminAuth();
  const [paying, setPaying] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [confirm, setConfirm] = useState(null); // 'ACCEPT' | 'RATE'
  const [currentRate, setCurrentRate] = useState(null);
  const [needsAccept, setNeedsAccept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const shift = quote.service_model === 'SHIFT_BASED';
  const quotedRate = Number(shift ? quote.per_shift_rate : quote.daily_rate) || 0;
  const rateUnit = shift ? 'shift' : 'day';
  const careRemaining = Math.max(Number(quote.total_amount || 0) - Number(quote.total_paid || 0), 0);
  const rejected = quote.status === 'REJECTED';

  const checkProducts = async () => {
    if (!quote.product_quote_id) { setNeedsAccept(false); return; }
    try {
      const res = await apiClient.getProductQuote(quote.product_quote_id);
      setNeedsAccept((res?.data?.line_items || []).some((li) => li.billed === false && !['PENDING', 'REJECTED'].includes(li.approval_status)));
    } catch {
      setNeedsAccept(false);
    }
  };

  useEffect(() => {
    checkProducts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote.product_quote_id]);

  const refresh = async () => {
    await checkProducts();
    await onChanged?.();
  };

  const openRateConfirm = async () => {
    setError('');
    setCurrentRate(null);
    setConfirm('RATE');
    try {
      const res = await apiClient.getQuotableBookings(clientId);
      const booking = (res?.data || []).find((b) => b.booking_id === quote.booking_id);
      setCurrentRate(booking ? Number(shift ? booking.shift_rate : booking.daily_rate) || 0 : null);
    } catch { /* the confirmation still states the new rate */ }
  };

  const run = async (action, successMessage) => {
    setConfirm(null);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await action();
      setNotice(res?.data?.held_for_approval?.length
        ? 'This booking was already charged for transport, so the new transport charge is waiting for approval.'
        : successMessage);
      await refresh();
    } catch (err) {
      setError(err.message || 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-gray-100 pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-xs text-gray-500">Booking quotation —</span>
        {!rejected && hasPermission('QUOTATION_RECORD_PAYMENT') && (careRemaining > 0.005 || quote.product_quote_id) && (
          <button type="button" onClick={() => setPaying(true)} className={`${buttonCls} border-blue-600 bg-blue-600 text-white hover:bg-blue-700`}>
            <CreditCard className="h-3 w-3" /> Pay
          </button>
        )}
        {!rejected && hasPermission('INVOICE_PAY_FROM_WALLET') && careRemaining > 0.005 && (
          <button type="button" onClick={() => setWalletOpen(true)} className={`${buttonCls} border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100`}>
            <Wallet className="h-3 w-3" /> Pay from wallet
          </button>
        )}
        {!rejected && needsAccept && hasPermission('QUOTATION_ACCEPT') && (
          <button type="button" disabled={busy} onClick={() => setConfirm('ACCEPT')} className={`${buttonCls} border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100`}>
            <PackageCheck className="h-3 w-3" /> Accept products
          </button>
        )}
        {!rejected && quotedRate > 0 && !quote.rate_applied_at && hasPermission('BOOKING_UPDATE_RATE') && (
          <button type="button" disabled={busy} onClick={openRateConfirm} className={`${buttonCls} border-gray-200 bg-white text-gray-700 hover:bg-gray-50`}>
            <Gauge className="h-3 w-3" /> Apply this rate
          </button>
        )}
        {quote.rate_applied_at && (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
            <CheckCircle2 className="h-3 w-3" /> Rate applied to the booking
          </span>
        )}
        {busy && <Loader2 className="h-3 w-3 animate-spin text-gray-400" />}
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
      {notice && <p className="text-xs text-emerald-700">{notice}</p>}

      {paying && (
        <PaymentAllocationModal
          quoteId={quote.quote_id}
          onClose={() => { setPaying(false); refresh(); }}
          onRecorded={() => { setPaying(false); setNotice('Payment recorded.'); refresh(); }}
        />
      )}

      {walletOpen && (
        <QuoteWalletModal
          quote={quote}
          onClose={() => setWalletOpen(false)}
          onApplied={(message) => { setWalletOpen(false); setError(''); setNotice(message); refresh(); }}
        />
      )}

      <Popup
        isOpen={confirm === 'ACCEPT'}
        onClose={() => setConfirm(null)}
        variant="warning"
        title="Accept the products on this quotation?"
        message={`The products and rentals are invoiced to booking ${quote.booking_code || ''} now. Rental units are marked as rented.`}
        primaryAction={{
          label: 'Accept & invoice',
          onClick: () => run(() => apiClient.acceptProductQuote(quote.product_quote_id), 'Products accepted and invoiced.'),
        }}
        secondaryAction={{ label: 'Cancel', onClick: () => setConfirm(null) }}
      />

      <Popup
        isOpen={confirm === 'RATE'}
        onClose={() => setConfirm(null)}
        variant="warning"
        title="Apply this rate to the booking?"
        message={`Booking ${quote.booking_code || ''} is billed ${currentRate !== null ? `${money(currentRate)} per ${rateUnit} now. It will be billed ` : ''}${money(quotedRate)} per ${rateUnit} from the next ${rateUnit} invoiced. Days already invoiced and staff pay do not change.`}
        primaryAction={{ label: 'Apply rate', onClick: () => run(() => apiClient.applyQuoteRate(quote.quote_id), 'Booking rate updated.') }}
        secondaryAction={{ label: 'Cancel', onClick: () => setConfirm(null) }}
      />
    </div>
  );
};

const QuoteWalletModal = ({ quote, onClose, onApplied }) => {
  const [options, setOptions] = useState(null);
  const [amount, setAmount] = useState('');
  const [useOther, setUseOther] = useState(false);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiClient.getQuoteWalletOptions(quote.quote_id)
      .then((res) => {
        const data = res?.data;
        setOptions(data);
        const suggested = Math.min(Number(data?.remaining) || 0, Number(data?.unreserved) || 0);
        setAmount(suggested > 0 ? String(suggested) : '');
      })
      .catch((err) => setError(err.message || 'Failed to load the wallet'));
  }, [quote.quote_id]);

  const value = parseFloat(amount) || 0;
  const available = options ? Number(options.unreserved) + (useOther ? Number(options.other_reserved) : 0) : 0;
  const maximum = options ? Math.min(Number(options.remaining), available) : 0;
  const takesFromOthers = !!options && useOther && value > Number(options.unreserved) + 0.005;
  const valid = value > 0 && value <= maximum + 0.005 && (!takesFromOthers || reason.trim());

  const submit = async (e) => {
    e.preventDefault();
    if (!valid) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await apiClient.applyWalletToQuote(quote.quote_id, {
        amount: value, use_other_reserved: takesFromOthers, reason: reason.trim() || undefined,
      });
      const cleared = Number(res?.data?.arrears_cleared) || 0;
      onApplied(`${money(res?.data?.applied)} applied from the wallet.${cleared > 0 ? ` ${money(cleared)} of it cleared outstanding charges.` : ''}`);
    } catch (err) {
      setError(err.message || 'Failed to apply wallet money');
    } finally {
      setSubmitting(false);
    }
  };

  const row = (label, figure) => (
    <div className="flex justify-between text-xs">
      <span className="text-slate-500">{label}</span>
      <span className="font-semibold text-slate-800 tabular-nums">{money(figure)}</span>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={submit} className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Pay from wallet</h3>
            <p className="mt-0.5 text-xs text-slate-400">{quote.estimate_number} · booking {quote.booking_code}</p>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {!options && !error && (
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading…
            </div>
          )}
          {options && (
            <>
              <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3">
                {row('Due on care charges', options.remaining)}
                {row('Wallet balance', options.wallet_balance)}
                {row('Not reserved for any booking', options.unreserved)}
                {row('Reserved for other bookings', options.other_reserved)}
              </div>
              {options.arrears > 0.005 && (
                <p className="text-xs text-amber-700">{money(options.arrears)} is outstanding on this booking and is cleared first.</p>
              )}
              {options.registration_fee_remaining > 0.005 && (
                <p className="text-xs text-amber-700">The registration fee cannot be paid from the wallet. Record it as a payment.</p>
              )}
              <p className="text-xs text-slate-500">The money is reserved for this booking and used as its days are invoiced.</p>

              {options.can_use_reserved && options.other_reserved > 0.005 && (
                <label className="flex items-start gap-2 text-xs text-slate-700">
                  <input type="checkbox" className="mt-0.5" checked={useOther} onChange={(e) => setUseOther(e.target.checked)} />
                  Also use money reserved for the client&apos;s other bookings
                </label>
              )}

              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-500">Amount to apply (up to {money(maximum)})</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  onWheel={(e) => e.target.blur()}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-500"
                />
              </div>

              {takesFromOthers && (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-500">Reason for using other bookings&apos; money (required)</label>
                  <textarea
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    rows={2}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-500"
                  />
                </div>
              )}
            </>
          )}
          {error && <p className="text-xs text-red-600">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">
            Cancel
          </button>
          <button type="submit" disabled={!valid || submitting} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Apply
          </button>
        </div>
      </form>
    </div>
  );
};

export default BookingQuoteActions;
