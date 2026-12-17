// How an advance is paid: method, and the company account it comes out of. The chosen account's
// balance goes down by the advance; cash comes out of petty cash. Same choices as a payout.
import React from 'react';
import { AccountCards, MethodChips } from '../user_managemnet/payoutUi';
import { companyLabel } from '../user_managemnet/payoutFormat';

export const EMPTY_ADVANCE_PAYMENT = { method: 'BANK_TRANSFER', accountId: '' };

/** '' when complete, else what is missing. */
export const advancePaymentError = (p) => (p.method === 'BANK_TRANSFER' && !p.accountId ? 'Choose the company account the advance is paid from.' : '');

export const advancePaymentBody = (p) => ({ payment_method: p.method, company_bank_account_id: p.method === 'CASH' ? null : p.accountId || null });

export const advanceAccountName = (accounts, id) => {
  const a = accounts.find((x) => String(x.account_id) === String(id));
  return a ? [a.account_nickname || a.bank_name, a.account_number].filter(Boolean).join(' · ') : '';
};

export default function AdvancePaymentFields({ value, onChange, accounts = [] }) {
  const usable = accounts.filter((a) => !a.is_petty_cash && a.is_active !== false);
  return (
    <div className="flex flex-col gap-3.5">
      <div>
        <div className="mb-1 text-xs font-semibold text-slate-600">Method</div>
        <MethodChips value={value.method} onChange={(method) => onChange({ ...value, method })} />
      </div>
      {value.method && value.method !== 'CASH' && (
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-600">Paid from (company account){value.method === 'CHEQUE' ? ' · optional' : ''}</div>
          {usable.length === 0
            ? <div className="text-[13px] text-slate-500">No company bank accounts.</div>
            : <AccountCards row items={usable} selected={value.accountId} idKey="account_id" labelFn={companyLabel} onSelect={(id) => onChange({ ...value, accountId: id })} />}
        </div>
      )}
    </div>
  );
}
