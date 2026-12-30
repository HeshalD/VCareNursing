import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, X, CreditCard, ArrowRight } from 'lucide-react';
import apiClient from '../../../api/api';
import DateInput, { todayISO } from '../../../components/common/DateInput';

// Staff enter what was received. Where it goes is decided by the server
// (backend/services/paymentRouting.js) and shown here before it is recorded.

const PAYMENT_METHODS = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];

const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
const fmt = (v) => money.format(Number(v || 0));

const labelCls  = 'block text-xs font-semibold uppercase tracking-wide text-slate-500 mb-1';
const inputCls  = 'w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500';
const selectCls = `${inputCls} cursor-pointer`;

const emptyForm = () => ({
  total_amount: '',
  payment_method: 'CASH',
  bank_account_id: '',
  cheque_number: '',
  cheque_date: '',
  reference_number: '',
  notes: '',
  // Defaults to today; the admin can move it back for a payment that was
  // actually received earlier than it's being entered.
  payment_date: todayISO(),
});

const optionId = (o) => o.quote_id || o.booking_id;

// Where the money goes. Only asks when more than one booking or quotation fits.
const PlanPanel = ({ amount, loading, plan, question, choice, onChoose, error, onRetry }) => {
  let body;
  if (!(amount > 0)) {
    body = <p className="text-sm text-slate-500">Enter the amount and the system works this out.</p>;
  } else if (error) {
    body = (
      <p className="text-sm text-rose-700">
        {error} <button type="button" onClick={onRetry} className="font-semibold underline">Try again</button>
      </p>
    );
  } else if (loading) {
    body = <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Working out where this goes…</p>;
  } else if (plan && plan.kind !== 'ASK') {
    body = (
      <>
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-900"><ArrowRight className="h-4 w-4 shrink-0 text-emerald-600" />{plan.title}</p>
        <dl className="mt-2 space-y-1">
          {(plan.lines || []).map((l) => (
            <div key={l.label} className="flex justify-between gap-4 text-sm">
              <dt className="text-slate-600">{l.label}</dt>
              <dd className="tabular-nums text-slate-900">{fmt(l.amount)}</dd>
            </div>
          ))}
        </dl>
        {plan.review && (
          <p className="mt-2 text-xs text-slate-500">You can record this now. It will also be listed for a manager to check.</p>
        )}
      </>
    );
  }
  return (
    <section className="space-y-3" aria-live="polite">
      <h3 className="text-sm font-bold text-slate-700 uppercase tracking-wide">Where this goes</h3>
      {question && amount > 0 && !error && (
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm text-slate-700">What did the client pay for?</legend>
          {[...question, { unsure: true, title: 'I\'m not sure', detail: 'Kept in the wallet for a manager to check' }].map((o) => {
            const id = o.unsure ? 'unsure' : optionId(o);
            return (
              <label key={id} className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 ${choice === id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white hover:bg-slate-50'}`}>
                <input type="radio" name="payment-target" checked={choice === id} onChange={() => onChoose(id, o)} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-900">{o.title}</span>
                  <span className="block text-xs text-slate-500">{o.detail}{o.amount > 0.5 ? ` ${fmt(o.amount)}` : ''}</span>
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {body && <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">{body}</div>}
    </section>
  );
};

export default function RecordPaymentDrawer({ open, clientId, onClose, onSuccess }) {
  const [form, setForm] = useState(emptyForm);
  const [slipFile, setSlipFile]         = useState(null);
  const [bankAccounts, setBankAccounts] = useState([]);
  const [loading, setLoading]           = useState(false);
  const [error, setError]               = useState('');

  const [plan, setPlan]               = useState(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError]     = useState('');
  const [question, setQuestion]       = useState(null); // the options, while staff have to pick one
  const [choice, setChoice]           = useState('');
  const [target, setTarget]           = useState({});   // { booking_id } | { quote_id } | { unsure }
  const planRequest = useRef(0);

  const amount = parseFloat(form.total_amount) || 0;

  useEffect(() => {
    if (!open) return;
    apiClient.getBankAccounts()
      .then(res => setBankAccounts(res.data || []))
      .catch(() => {});
  }, [open]);

  const resetPlan = useCallback(() => {
    setPlan(null);
    setPlanError('');
    setQuestion(null);
    setChoice('');
    setTarget({});
  }, []);

  useEffect(() => {
    if (!open) {
      setForm(emptyForm());
      setSlipFile(null);
      setError('');
      resetPlan();
    }
  }, [open, resetPlan]);

  const showPlan = (next) => {
    setPlan(next);
    if (next?.kind === 'ASK') setQuestion(next.options);
  };

  const fetchPlan = useCallback(async () => {
    const mine = ++planRequest.current;
    setPlanLoading(true);
    setPlanError('');
    try {
      const res = await apiClient.getClientPaymentPlan(clientId, { amount, ...target });
      if (mine === planRequest.current) showPlan(res.data);
    } catch (err) {
      if (mine === planRequest.current) { setPlan(null); setPlanError(err.message || 'Could not work out where this goes.'); }
    } finally {
      if (mine === planRequest.current) setPlanLoading(false);
    }
  }, [clientId, amount, target]);

  useEffect(() => {
    if (!open || !clientId || !(amount > 0)) { planRequest.current += 1; setPlanLoading(false); return undefined; }
    setPlanLoading(true);
    const timer = setTimeout(fetchPlan, 400);
    return () => clearTimeout(timer);
  }, [open, clientId, amount, fetchPlan]);

  const updateField = (field, value) => setForm(f => ({ ...f, [field]: value }));
  const changeAmount = (value) => { updateField('total_amount', value); resetPlan(); };
  const choose = (id, o) => {
    setChoice(id);
    setPlan(null);
    setTarget(o.unsure ? { unsure: true } : o.quote_id ? { quote_id: o.quote_id } : { booking_id: o.booking_id });
  };

  const planReady = !!plan && !['ASK', 'GONE'].includes(plan.kind) && !planLoading;
  const canSubmit = amount > 0 && !!form.payment_date && planReady;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!canSubmit) return;
    setError('');
    const payload = {
      total_amount: amount,
      payment_method: form.payment_method,
      bank_account_id: form.bank_account_id || null,
      cheque_number: form.cheque_number || null,
      cheque_date: form.cheque_date || null,
      reference_number: form.reference_number || null,
      notes: form.notes || null,
      payment_date: form.payment_date || null,
      plan_key: plan.key,
      ...target,
    };
    try {
      setLoading(true);
      const response = await apiClient.recordClientPayment(clientId, payload, slipFile || null);
      onSuccess(response.record || response);
    } catch (err) {
      setError(err.message || 'Failed to record payment');
      // Something changed on the account since the plan was shown: show the new one.
      if (err.code === 'PLAN_CHANGED') {
        setQuestion(null);
        setChoice('');
        setTarget({});
      }
    } finally {
      setLoading(false);
    }
  };

  const needsBank   = ['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(form.payment_method);
  const needsCheque = form.payment_method === 'CHEQUE';

  if (!open) return null;

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} />
      <div className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col bg-white shadow-2xl">

        {/* Header */}
        <div className="shrink-0 flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100">
              <CreditCard className="h-4 w-4 text-emerald-600" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">Record Client Payment</h2>
              <p className="text-xs text-slate-500">Enter what was received. The system puts it in the right place.</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="rounded-xl p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable body */}
        <form id="record-payment-form" onSubmit={handleSubmit} className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">

            {/* Payment Details */}
            <section className="space-y-4">
              <h3 className="text-sm font-bold text-slate-700 uppercase tracking-wide">Payment Details</h3>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className={labelCls}>Total Amount Received (LKR) *</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="0.00"
                    required
                    className={inputCls}
                    value={form.total_amount}
                    onChange={e => changeAmount(e.target.value)}
                    onWheel={e => e.target.blur()}
                  />
                </div>

                <div>
                  <label className={labelCls}>Payment Date *</label>
                  <DateInput
                    required
                    max={todayISO()}
                    className={inputCls}
                    value={form.payment_date}
                    onChange={e => updateField('payment_date', e.target.value)}
                  />
                  <p className="mt-1 text-xs text-slate-400">When the money was received.</p>
                </div>

                <div>
                  <label className={labelCls}>Payment Method *</label>
                  <select
                    required
                    className={selectCls}
                    value={form.payment_method}
                    onChange={e => updateField('payment_method', e.target.value)}
                  >
                    {PAYMENT_METHODS.map(m => (
                      <option key={m} value={m}>{m.replace('_', ' ')}</option>
                    ))}
                  </select>
                </div>

                {needsBank && (
                  <div>
                    <label className={labelCls}>Bank Account *</label>
                    <select
                      required
                      className={selectCls}
                      value={form.bank_account_id}
                      onChange={e => updateField('bank_account_id', e.target.value)}
                    >
                      <option value="">Select account…</option>
                      {bankAccounts.map(a => (
                        <option key={a.account_id} value={a.account_id}>
                          {a.account_nickname} — {a.bank_name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {needsCheque && (
                  <>
                    <div>
                      <label className={labelCls}>Cheque Number *</label>
                      <input
                        type="text"
                        required
                        className={inputCls}
                        value={form.cheque_number}
                        onChange={e => updateField('cheque_number', e.target.value)}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Cheque Date *</label>
                      <DateInput
                        required
                        className={inputCls}
                        value={form.cheque_date}
                        onChange={e => updateField('cheque_date', e.target.value)}
                      />
                    </div>
                  </>
                )}

                <div>
                  <label className={labelCls}>Reference Number</label>
                  <input
                    type="text"
                    placeholder="Optional"
                    className={inputCls}
                    value={form.reference_number}
                    onChange={e => updateField('reference_number', e.target.value)}
                  />
                </div>

                <div>
                  <label className={labelCls}>Payment Slip (optional)</label>
                  <input
                    type="file"
                    accept="image/*,application/pdf"
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-1 file:text-xs file:font-semibold"
                    onChange={e => setSlipFile(e.target.files?.[0] || null)}
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className={labelCls}>Notes</label>
                  <textarea
                    rows={2}
                    placeholder="Optional notes about this payment"
                    className={inputCls}
                    value={form.notes}
                    onChange={e => updateField('notes', e.target.value)}
                  />
                </div>
              </div>
            </section>

            <PlanPanel
              amount={amount}
              loading={planLoading}
              plan={plan}
              question={question}
              choice={choice}
              onChoose={choose}
              error={planError}
              onRetry={fetchPlan}
            />

            {error && (
              <div role="alert" className="rounded-xl bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700 border border-rose-200">
                {error}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="shrink-0 flex items-center justify-end gap-3 border-t border-slate-200 px-6 py-4">
            <button
              type="button"
              onClick={onClose}
              disabled={loading}
              className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit || loading}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {loading ? 'Recording…' : 'Record Payment'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
