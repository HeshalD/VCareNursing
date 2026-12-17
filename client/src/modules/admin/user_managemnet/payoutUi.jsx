// Shared look and helpers for the staff Payouts / Bonuses / Deductions tabs and the Record payout window:
// money and date formats, buttons, chips, pills, the right-hand drawer and the centred dialog.
// Both overlays move focus in, keep Tab inside, close on Escape and give focus back.
import React, { useRef } from 'react';
import { X } from 'lucide-react';
import { METHOD_LABEL, useFocusTrap } from './payoutFormat';

// ── look ──
const BTN = 'inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-4 text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';
const BTN_TONE = {
  neutral: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
  primary: 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700',
  danger: 'border-red-600 bg-red-600 text-white hover:bg-red-700',
  dangerOutline: 'border-red-200 bg-white text-red-700 hover:bg-red-50',
  ghost: 'border-transparent bg-transparent text-blue-700 hover:bg-blue-50',
  dangerGhost: 'border-transparent bg-transparent text-red-700 hover:bg-red-50',
  amber: 'border-amber-600 bg-amber-600 text-white hover:bg-amber-700',
};
export const Btn = ({ tone = 'neutral', small = false, className = '', ...p }) => <button type="button" className={`${BTN} ${small ? '!h-8 !px-3 !text-[13px]' : ''} ${BTN_TONE[tone]} ${className}`} {...p} />;
export const Chip = ({ on, children, className = '', ...p }) => (
  <button type="button" aria-pressed={!!on} className={`whitespace-nowrap rounded-full border px-3.5 py-1.5 text-[13px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${on ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'} ${className}`} {...p}>{children}</button>
);
export const Cap = ({ children, className = '' }) => <div className={`text-xs font-bold uppercase tracking-wide text-slate-500 ${className}`}>{children}</div>;
const PILL = { ok: 'bg-emerald-50 text-emerald-700', bad: 'bg-red-50 text-red-700', warn: 'bg-amber-50 text-amber-700', mute: 'bg-slate-100 text-slate-600', info: 'bg-blue-50 text-blue-700', vio: 'bg-violet-50 text-violet-700' };
export const Pill = ({ tone = 'info', small = false, children, className = '' }) => (
  <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full font-semibold ${small ? 'px-2 py-0.5 text-xs' : 'px-2.5 py-0.5 text-[13px]'} ${PILL[tone]} ${className}`}>{children}</span>
);
export const Card = ({ className = '', children, ...p }) => <div className={`rounded-xl border border-slate-200 bg-white ${className}`} {...p}>{children}</div>;
export const Label = ({ htmlFor, children }) => <label htmlFor={htmlFor} className="mb-1 block text-xs font-semibold text-slate-600">{children}</label>;
export const Skeleton = ({ className = '' }) => <div className={`animate-pulse rounded-md bg-slate-100 ${className}`} />;
export const ErrorNote = ({ children }) => <div role="alert" className="rounded-lg bg-red-50 px-3 py-2.5 text-[13px] font-semibold text-red-700">{children}</div>;

export function AccountCards({ items, selected, onSelect, idKey, labelFn, row = false }) {
  return (
    <div className={row ? 'flex flex-wrap gap-2' : 'flex flex-col gap-2'}>
      {items.map((a) => {
        const on = String(selected) === String(a[idKey]);
        const l = labelFn(a);
        return (
          <button key={a[idKey]} type="button" aria-pressed={on} onClick={() => onSelect(a[idKey])}
            className={`block rounded-xl border px-3.5 py-2.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${row ? '' : 'w-full'} ${on ? 'border-blue-600 bg-blue-50' : 'border-slate-300 bg-white hover:bg-slate-50'}`}>
            <b className="text-sm text-slate-900">{l.main}</b>
            {l.line && <span className="block text-[13px] text-slate-500">{l.line}</span>}
          </button>
        );
      })}
    </div>
  );
}

// Right-hand drawer.
export function Drawer({ open, onClose, label, title, subtitle, children, footer, busy = false }) {
  const ref = useRef(null);
  useFocusTrap(ref, open, { onEscape: () => { if (!busy) onClose(); } });
  if (!open) return null;
  return (
    <>
      <button type="button" aria-label="Close" tabIndex={-1} className="fixed inset-0 z-40 bg-slate-900/40" onClick={() => { if (!busy) onClose(); }} />
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[480px] flex-col bg-white shadow-2xl outline-none">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0"><div className="text-base font-semibold text-slate-900">{title}</div>{subtitle && <div className="text-[13px] text-slate-500">{subtitle}</div>}</div>
          <Btn small data-close onClick={onClose} disabled={busy}><X className="h-4 w-4" aria-hidden="true" />Close</Btn>
        </div>
        <div className="flex flex-1 flex-col gap-[18px] overflow-y-auto p-5 text-sm text-slate-700 [&>*]:shrink-0">{children}</div>
        {footer && <div className="flex gap-2.5 border-t border-slate-200 px-5 py-3.5">{footer}</div>}
      </div>
    </>
  );
}

// Centred dialog for short questions.
export function Dialog({ open = true, onClose, label, children, width = 460, z = 70 }) {
  const ref = useRef(null);
  useFocusTrap(ref, open, { onEscape: onClose });
  if (!open) return null;
  return (
    <div className="fixed inset-0 flex items-center justify-center bg-slate-900/45 p-4" style={{ zIndex: z }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className="flex w-full flex-col gap-3 rounded-xl border border-slate-200 bg-white p-5 shadow-2xl outline-none" style={{ maxWidth: width }}>
        {children}
      </div>
    </div>
  );
}

// Bank transfer / cheque / cash, as chips.
export function MethodChips({ value, onChange, label = 'Payment method' }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {Object.entries(METHOD_LABEL).map(([k, l]) => <Chip key={k} on={value === k} onClick={() => onChange(k)}>{l}</Chip>)}
    </div>
  );
}
