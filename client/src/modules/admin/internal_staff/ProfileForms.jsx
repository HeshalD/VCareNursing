// Goal drawer, advance drawer and the "generate salary sheet" month picker.
import React, { useState } from 'react';
import apiClient from '../../../api/api';
import { money, monthLabel, currentMonth, addMonths } from '../../../utils/internalSalary';
import { Btn, Chip, Drawer, Dialog, Confirm, field } from './ui';

const Label = ({ htmlFor, children }) => <label htmlFor={htmlFor} className="mb-1 block text-xs font-semibold text-slate-600">{children}</label>;
const Err = ({ show, children }) => (show ? <p className="mt-1 text-xs text-red-700">{children}</p> : null);

export const GOAL_LABEL = { REGISTRATION_COUNT: 'Registrations', RECRUITMENT_COUNT: 'Recruitments' };

const useGuardedClose = (dirty, onClose) => {
  const [asking, setAsking] = useState(false);
  return {
    requestClose: () => (dirty ? setAsking(true) : onClose()),
    discard: asking && (
      <Confirm title="Discard changes?" body="You have unsaved changes. If you close now they will be lost." okLabel="Discard" cancelLabel="Keep editing" variant="danger" onOk={onClose} onCancel={() => setAsking(false)} />
    ),
  };
};

export const GoalDrawer = ({ staffId, name, goal, defaultType = 'REGISTRATION_COUNT', onClose, onSaved, toast }) => {
  const initial = {
    type: goal ? goal.goal_type : defaultType,
    target: goal ? String(goal.target_count) : '',
    reward: goal ? String(parseFloat(goal.reward_amount)) : '',
    month: goal ? goal.month || '' : currentMonth(),
  };
  const [f, setF] = useState(initial);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const { requestClose, discard } = useGuardedClose(JSON.stringify(f) !== JSON.stringify(initial), onClose);
  const badTarget = !(parseInt(f.target, 10) > 0);
  const badReward = f.reward === '' || parseFloat(f.reward) < 0;

  const save = async () => {
    setTried(true);
    if (badTarget || badReward) return;
    setSaving(true);
    const figures = { target_count: parseInt(f.target, 10), reward_amount: parseFloat(f.reward) };
    try {
      if (goal) await apiClient.updateStaffGoal(goal.id, figures);
      else await apiClient.createStaffGoal(staffId, { ...figures, month: f.month || null, goal_type: f.type });
      toast(goal ? 'Goal updated' : 'Goal added');
      await onSaved();
      onClose();
    } catch (e) {
      toast(e.message || 'Failed to save goal', 'error');
      setSaving(false);
    }
  };

  const options = [[currentMonth(), `This month · ${monthLabel(currentMonth())}`], [addMonths(currentMonth(), 1), `Next month · ${monthLabel(addMonths(currentMonth(), 1))}`], ['', 'Recurring']];

  return (
    <>
      <Drawer title={goal ? 'Edit goal' : 'Add goal'} sub={name} onClose={requestClose} footer={<><Btn onClick={requestClose}>Cancel</Btn><Btn variant="primary" busy={saving} onClick={save}>Save goal</Btn></>}>
        <div>
          <Label>Goal for</Label>
          {goal
            ? <p className="text-sm text-slate-600">{GOAL_LABEL[f.type]}</p>
            : <div className="flex flex-wrap gap-1.5">{Object.entries(GOAL_LABEL).map(([value, label]) => <Chip key={value} on={f.type === value} onClick={() => setF({ ...f, type: value })}>{label}</Chip>)}</div>}
        </div>
        <div>
          <Label htmlFor="g-target">Target {GOAL_LABEL[f.type].toLowerCase()} *</Label>
          <input id="g-target" type="number" min="1" className={field} value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} />
          <Err show={tried && badTarget}>Enter a target of 1 or more.</Err>
        </div>
        <div>
          <Label htmlFor="g-reward">Reward amount (LKR) *</Label>
          <input id="g-reward" type="number" min="0" className={field} value={f.reward} onChange={(e) => setF({ ...f, reward: e.target.value })} />
          <Err show={tried && badReward}>Enter the reward amount.</Err>
        </div>
        <div>
          <Label>Applies to</Label>
          {goal
            ? <p className="text-sm text-slate-600">{goal.month ? monthLabel(goal.month) : 'Recurring'}</p>
            : <div className="flex flex-wrap gap-1.5">{options.map(([value, label]) => <Chip key={label} on={f.month === value} onClick={() => setF({ ...f, month: value })}>{label}</Chip>)}</div>}
        </div>
      </Drawer>
      {discard}
    </>
  );
};

export const AdvanceDrawer = ({ staffId, name, onClose, onSaved, toast }) => {
  const [f, setF] = useState({ amount: '', month: currentMonth(), reason: '' });
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const amount = parseFloat(f.amount);
  const { requestClose, discard } = useGuardedClose(!!(f.amount || f.reason), onClose);

  const save = async () => {
    setTried(true);
    if (!(amount > 0)) return;
    setSaving(true);
    try {
      await apiClient.giveStaffAdvance(staffId, { amount, month: f.month, reason: f.reason });
      toast(`Advance of ${money(amount)} given`);
      await onSaved();
      onClose();
    } catch (e) {
      toast(e.message || 'Failed to give advance', 'error');
      setSaving(false);
    }
  };

  return (
    <>
      <Drawer title="Give advance" sub={name} onClose={requestClose} footer={<><Btn onClick={requestClose}>Cancel</Btn><Btn variant="primary" busy={saving} onClick={save}>Give advance</Btn></>}>
        <div>
          <Label htmlFor="a-amount">Amount (LKR) *</Label>
          <input id="a-amount" type="number" min="1" className={field} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
          <Err show={tried && !(amount > 0)}>Enter an amount above 0.</Err>
        </div>
        <div>
          <Label>Deduct from salary of</Label>
          <div className="flex flex-wrap gap-1.5">
            {[0, 1, 2].map((k) => addMonths(currentMonth(), k)).map((m) => <Chip key={m} on={f.month === m} onClick={() => setF({ ...f, month: m })}>{monthLabel(m)}</Chip>)}
          </div>
        </div>
        <div>
          <Label htmlFor="a-reason">Reason (optional)</Label>
          <input id="a-reason" className={field} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
        </div>
        <div className="rounded-[10px] border border-slate-200 bg-slate-50 px-3 py-2.5 text-[13px] text-slate-600">
          {amount > 0 ? money(amount) : 'The advance'} will be deducted from the {monthLabel(f.month)} salary sheet of {name}.
        </div>
      </Drawer>
      {discard}
    </>
  );
};

export const GenerateSheetDialog = ({ staffId, sheets, onClose, onCreated, toast }) => {
  // Current month and the 11 before it.
  const months = Array.from({ length: 12 }, (_, k) => addMonths(currentMonth(), -k));
  const exists = (m) => sheets.some((s) => s.month === m);
  const [month, setMonth] = useState(() => months.find((m) => !exists(m)) || '');
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    try {
      const res = await apiClient.createSalarySheet(staffId, month);
      onCreated(res.sheet.id);
    } catch (e) {
      toast(e.message || 'Failed to generate salary sheet', 'error');
      setBusy(false);
    }
  };

  return (
    <Dialog title="Generate salary sheet" onClose={onClose} footer={<><Btn onClick={onClose}>Cancel</Btn><Btn variant="primary" busy={busy} disabled={!month} onClick={create}>Create draft</Btn></>}>
      <p className="text-[13px] text-slate-500">Choose the month. Months that already have a sheet are disabled.</p>
      <div className="mt-3.5 flex flex-wrap gap-2">
        {months.map((m) => <Chip key={m} on={month === m} disabled={exists(m)} onClick={() => setMonth(m)}>{monthLabel(m)}{exists(m) ? ' · exists' : ''}</Chip>)}
      </div>
    </Dialog>
  );
};
