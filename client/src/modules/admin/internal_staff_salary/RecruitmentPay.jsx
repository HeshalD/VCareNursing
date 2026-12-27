// Recruitment pay on the salary sheet. The admin chooses: per recruit, goal reward, both or neither.
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { money, fmtDate, monthLabel } from '../../../utils/internalSalary';
import { card, cap, field, Btn, Pill } from '../internal_staff/ui';

const num = (v) => Math.max(0, parseFloat(v) || 0);

const RecruitmentPay = ({ recruits, goal, payStart, month, locked, mode, amounts, total, onMode, onAmounts }) => {
  const [each, setEach] = useState('');
  const payGoal = mode === 'GOAL' || mode === 'BOTH';
  const payPer = mode === 'PER_RECRUIT' || mode === 'BOTH';
  const setMethods = (g, per) => onMode(g && per ? 'BOTH' : g ? 'GOAL' : per ? 'PER_RECRUIT' : 'NONE');
  const count = recruits.length;
  const achieved = !!goal && count >= goal.target_count;
  const beforeStart = month < payStart.slice(0, 7);

  return (
    <div className={`${card} px-5 py-4`}>
      <b className="text-sm">Recruitment pay · {count} recruit{count === 1 ? '' : 's'}</b>
      <p className="mb-3 text-[13px] text-slate-500">
        {beforeStart
          ? `Recruitments are paid from ${fmtDate(payStart)}, so none count towards ${monthLabel(month)}.`
          : `Staff added in ${monthLabel(month)}. Choose how to reward them, or leave both off to pay nothing.`}
      </p>
      <div className="flex flex-wrap gap-2.5">
        {[
          { label: 'Pay per recruit', desc: 'An amount for each recruit', on: payPer, disabled: locked, toggle: () => setMethods(payGoal, !payPer) },
          { label: 'Pay per goal', desc: goal ? 'Fixed reward when the monthly goal is met' : 'No recruitment goal is set on this staff profile', on: payGoal, disabled: locked || (!goal && !payGoal), toggle: () => setMethods(!payGoal, payPer) },
        ].map((m) => (
          <label key={m.label} className={`flex min-w-56 flex-1 items-start gap-2.5 rounded-[10px] border p-3 ${m.on ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white'} ${m.disabled ? 'opacity-60' : 'cursor-pointer'}`}>
            <input type="checkbox" className="mt-0.5" checked={m.on} disabled={m.disabled} onChange={m.toggle} />
            <span><span className="block text-sm font-semibold text-slate-900">{m.label}</span><span className="block text-xs text-slate-500">{m.desc}</span></span>
          </label>
        ))}
      </div>

      {payGoal && goal && (
        <div className={`mt-3.5 flex justify-between gap-2 rounded-[10px] border px-3.5 py-3 ${achieved ? 'border-emerald-200 bg-emerald-50' : 'border-slate-200 bg-slate-50'}`}>
          <div><b className="text-sm">Goal: {goal.target_count} recruitments</b><div className="text-[13px] text-slate-500">Reward {money(goal.reward_amount)}</div></div>
          <Pill tone={achieved ? 'ok' : 'mute'}>{achieved ? 'Goal achieved' : `${goal.target_count - count} to go`}</Pill>
        </div>
      )}

      {payPer && (
        <div className="mt-3.5">
          {!locked && count > 0 && (
            <form
              className="mb-2 flex flex-wrap items-center gap-2 rounded-[10px] bg-slate-50 px-3 py-2"
              onSubmit={(e) => { e.preventDefault(); if (each !== '') onAmounts(Object.fromEntries(recruits.map((r) => [r.id, String(num(each))]))); }}
            >
              <label htmlFor="recruit-each" className="text-[13px] font-semibold text-slate-600">Same amount for everyone</label>
              <input id="recruit-each" type="number" min="0" step="0.01" className={`${field} !h-9 !w-32 text-right`} value={each} onChange={(e) => setEach(e.target.value)} onWheel={(e) => e.target.blur()} />
              <Btn sm type="submit" disabled={each === ''}>Apply to all {count}</Btn>
            </form>
          )}
          <div className={`${cap} mb-1.5`}>Amount per recruit</div>
          {recruits.map((r) => (
            <div key={r.id} className="flex items-center justify-between gap-3 border-b border-slate-100 py-1.5">
              <div>
                <Link to={`/admin/staff/${r.staff_profile_id}/detail`} className="text-sm hover:text-blue-700">{r.staff_name}</Link>
                <div className="text-xs text-slate-500">{r.staff_code || 'No code'} · Added {fmtDate(r.recruited_on)} · {r.has_worked ? 'Has worked' : 'Not worked yet'}</div>
              </div>
              <input type="number" min="0" step="0.01" aria-label={`Amount for ${r.staff_name}`} className={`${field} !h-9 !w-32 text-right`} disabled={locked} value={amounts[r.id] ?? ''} onChange={(e) => onAmounts({ [r.id]: e.target.value })} onWheel={(e) => e.target.blur()} />
            </div>
          ))}
          {!count && <p className="py-2.5 text-[13px] text-slate-500">No recruits to pay for this month.</p>}
        </div>
      )}

      <div className="mt-3.5 flex items-center justify-between rounded-[10px] bg-blue-600 px-4 py-2.5 text-white">
        <span className="text-xs font-bold uppercase tracking-wide text-blue-100">Applied to payslip</span>
        <b className="tabular-nums">{money(total)}</b>
      </div>
    </div>
  );
};

export default RecruitmentPay;
