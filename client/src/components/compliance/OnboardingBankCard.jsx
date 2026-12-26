import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, BadgeCheck, Check, Landmark, Loader2, Lock, Pencil } from 'lucide-react';
import apiClient from '../../api/api';
import BankSelect from '../common/BankSelect';

// Bank details card on the document upload page (applicant / staff, translated) and on
// the admin Worker Verification page for pending applications (English).
//
// props:
//   scope        api scope, see apiClient.complianceBasePath
//   mode         'public' | 'admin'
//   bank         the `bank` object from the compliance GET response (or null while loading)
//   authToken    admin token to set on the api client before each call
//   canEdit      admin: STAFF_EDIT_BANK_ACCOUNT (public: always true, the server enforces the lock)
//   canVerify    admin may mark the details verified
//   onChange     called with the new `bank` object after a save / verify

const EMPTY = { account_holder_name: '', bank_name: '', branch_name: '', branch_code: '', account_number: '' };

const formFromBank = (bank, isAdmin) => (bank?.exists ? {
  account_holder_name: bank.account_holder_name || '',
  bank_name: bank.bank_name || '',
  branch_name: bank.branch_name || '',
  branch_code: bank.branch_code || '',
  // Public side never receives the full number: leaving it blank keeps the stored one.
  account_number: isAdmin ? (bank.account_number || '') : '',
} : EMPTY);

const formatDate = (v) => (v
  ? new Date(v).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
  : '');

const inputCls = 'w-full px-3 py-2.5 rounded-lg border border-slate-200 bg-white text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400 disabled:bg-slate-50';

const OnboardingBankCard = ({ scope, mode = 'public', bank, authToken, canEdit = true, canVerify = false, onChange }) => {
  const { t } = useTranslation('staffDocumentUpload');
  const isAdmin = mode === 'admin';
  const tx = (key, adminText, vars) => (isAdmin ? adminText : t(key, vars));

  const [current, setCurrent] = useState(bank);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(() => formFromBank(bank, isAdmin));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setCurrent(bank);
    setForm(formFromBank(bank, isAdmin));
    setEditing(false);
  }, [bank, isAdmin]);

  const exists = !!current?.exists;
  const locked = !!current?.locked;
  const showForm = canEdit && !locked && (!exists || editing);

  const set = (k) => (e) => {
    const v = typeof e === 'string' ? e : e.target.value;
    setForm((f) => ({ ...f, [k]: v }));
  };

  const call = async (fn) => {
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      if (authToken) apiClient.setToken(authToken);
      const res = await fn();
      const next = res?.data?.bank || null;
      setCurrent(next);
      setForm(formFromBank(next, isAdmin));
      setEditing(false);
      onChange?.(next);
      return true;
    } catch (err) {
      setError(err.message || tx('bank.errors.saveFailed', 'Could not save the bank details.'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    const accountNumber = form.account_number.replace(/[\s-]/g, '');
    if (!form.account_holder_name.trim() || !form.bank_name.trim() || !form.branch_name.trim()) {
      setError(tx('bank.errors.required', 'Account holder, bank and branch are required.'));
      return;
    }
    if (!exists && !accountNumber) {
      setError(tx('bank.errors.accountRequired', 'Account number is required.'));
      return;
    }
    if (accountNumber && !/^\d{5,20}$/.test(accountNumber)) {
      setError(tx('bank.errors.accountInvalid', 'Account number must be 5 to 20 digits.'));
      return;
    }
    if (form.branch_code && !/^\d{3}$/.test(form.branch_code.trim())) {
      setError(tx('bank.errors.branchCodeInvalid', 'Branch code must be 3 digits.'));
      return;
    }
    const ok = await call(() => apiClient.saveOnboardingBank(scope, { ...form, account_number: accountNumber }));
    if (ok) setSaved(true);
  };

  const status = !exists
    ? { label: tx('bank.status.notAdded', 'Not added'), cls: 'text-slate-500 bg-slate-50 border-slate-200' }
    : current.is_verified
      ? { label: tx('bank.status.verified', 'Verified'), cls: 'text-emerald-700 bg-emerald-50 border-emerald-200' }
      : { label: tx('bank.status.awaitingReview', 'Waiting for review'), cls: 'text-amber-700 bg-amber-50 border-amber-200' };

  const tone = current?.is_verified ? 'border-emerald-200' : 'border-slate-200';

  return (
    <div className={`rounded-xl border-2 bg-white p-4 sm:p-5 ${tone}`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Landmark className="w-4 h-4 text-indigo-500" />
            <h3 className="text-sm font-semibold text-slate-900">{tx('bank.title', 'Bank details')}</h3>
            <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full border ${status.cls}`}>
              {current?.is_verified && <BadgeCheck className="w-3 h-3" />}
              {status.label}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            {isAdmin
              ? (current?.is_verified
                ? `Verified by ${current.verified_by_name || 'Admin'} on ${formatDate(current.verified_at)}`
                : 'Submitted by the applicant. Copied to the staff record when the application is approved.')
              : t('bank.description')}
          </p>
        </div>
        {saving && <Loader2 className="w-4 h-4 animate-spin text-indigo-500 flex-shrink-0" />}
      </div>

      {error && (
        <div className="mt-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700 flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" /> <span>{error}</span>
        </div>
      )}
      {saved && !error && (
        <div className="mt-3 rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-700 flex items-center gap-2">
          <Check className="w-3.5 h-3.5 flex-shrink-0" /> {tx('bank.saved', 'Bank details saved.')}
        </div>
      )}

      {showForm ? (
        <form onSubmit={handleSave} className="mt-4 space-y-3">
          <div>
            <label className="text-xs font-semibold text-slate-600 block mb-1">{tx('bank.fields.holder', 'Account holder name')}</label>
            <input className={inputCls} value={form.account_holder_name} onChange={set('account_holder_name')} autoComplete="name" maxLength={255} />
          </div>
          <div>
            <label className="text-xs font-semibold text-slate-600 block mb-1">{tx('bank.fields.bank', 'Bank')}</label>
            <BankSelect value={form.bank_name} onChange={set('bank_name')} className={inputCls} />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="text-xs font-semibold text-slate-600 block mb-1">{tx('bank.fields.branch', 'Branch')}</label>
              <input className={inputCls} value={form.branch_name} onChange={set('branch_name')} maxLength={100} />
            </div>
            <div>
              <label className="text-xs font-semibold text-slate-600 block mb-1">{tx('bank.fields.branchCode', 'Branch code')}</label>
              <input className={inputCls} value={form.branch_code} onChange={set('branch_code')} inputMode="numeric" maxLength={3}
                placeholder={tx('bank.fields.optional', 'Optional')} />
            </div>
          </div>
          <div>
            <label className="text-xs font-semibold text-slate-600 block mb-1">{tx('bank.fields.account', 'Account number')}</label>
            <input className={inputCls} value={form.account_number} onChange={set('account_number')} inputMode="numeric" autoComplete="off" maxLength={30}
              placeholder={exists && !isAdmin ? t('bank.fields.keepAccount', { masked: current.account_number_masked }) : ''} />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            {exists && (
              <button type="button" onClick={() => { setEditing(false); setForm(formFromBank(current, isAdmin)); setError(''); }}
                className="px-4 py-2 rounded-lg border border-slate-200 bg-white text-sm font-medium text-slate-600 hover:bg-slate-50">
                {tx('bank.cancel', 'Cancel')}
              </button>
            )}
            <button type="submit" disabled={saving}
              className="px-5 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-500 disabled:opacity-60">
              {tx('bank.save', 'Save bank details')}
            </button>
          </div>
        </form>
      ) : exists ? (
        <div className="mt-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <dt className="text-xs text-slate-500">{tx('bank.fields.holder', 'Account holder name')}</dt>
            <dd className="font-medium text-slate-900 break-words">{current.account_holder_name}</dd>
            <dt className="text-xs text-slate-500">{tx('bank.fields.bank', 'Bank')}</dt>
            <dd className="font-medium text-slate-900 break-words">{current.bank_name}</dd>
            <dt className="text-xs text-slate-500">{tx('bank.fields.branch', 'Branch')}</dt>
            <dd className="font-medium text-slate-900 break-words">
              {current.branch_name}{current.branch_code ? ` (${current.branch_code})` : ''}
            </dd>
            <dt className="text-xs text-slate-500">{tx('bank.fields.account', 'Account number')}</dt>
            <dd className="font-mono font-medium text-slate-900">{isAdmin ? current.account_number : current.account_number_masked}</dd>
          </dl>

          {locked && !isAdmin && (
            <p className="mt-3 text-xs text-slate-500 flex items-start gap-1.5">
              <Lock className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
              {current.locked_reason === 'IN_USE' ? t('bank.lockedInUse') : t('bank.lockedVerified')}
            </p>
          )}

          <div className="mt-4 flex justify-end gap-2 flex-wrap">
            {canEdit && !locked && (
              <button type="button" onClick={() => { setEditing(true); setSaved(false); }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-200 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50">
                <Pencil className="w-3.5 h-3.5" /> {tx('bank.edit', 'Edit')}
              </button>
            )}
            {isAdmin && canVerify && !current.is_verified && (
              <button type="button" disabled={saving} onClick={() => call(() => apiClient.verifyOnboardingBank(scope))}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-500 disabled:opacity-60">
                <BadgeCheck className="w-4 h-4" /> Mark verified
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="mt-3 text-sm text-slate-500">
          {tx('bank.noneYet', 'No bank details submitted yet.')}
        </p>
      )}
    </div>
  );
};

export default OnboardingBankCard;
