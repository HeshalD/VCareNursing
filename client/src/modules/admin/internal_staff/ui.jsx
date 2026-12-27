// Shared primitives for the Internal Staff screens.
import React, { useEffect, useRef, useState, useCallback } from 'react';
import { X, Loader2 } from 'lucide-react';
import { PERIODS, periodLabel } from '../../../utils/internalSalary';

export const card = 'bg-white border border-slate-200 rounded-xl';
export const th = 'px-4 py-3 text-left text-xs font-bold uppercase tracking-wide text-slate-500';
export const cap = 'text-xs font-bold uppercase tracking-wide text-slate-500';
export const field = 'w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg outline-none text-slate-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-50 disabled:text-slate-500';

const BTN = {
  default: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100',
  primary: 'border-blue-600 bg-blue-600 text-white hover:bg-[#1d4ed8]',
  danger: 'border-red-600 bg-red-600 text-white hover:bg-red-700',
  success: 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700',
  ghost: 'border-transparent bg-transparent text-blue-700 hover:bg-blue-50',
};
export const Btn = ({ variant = 'default', sm, busy, className = '', children, disabled, type = 'button', ...rest }) => (
  <button
    type={type}
    disabled={disabled || busy}
    className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${sm ? 'h-8 px-2.5 text-[13px]' : 'h-9 px-3.5 text-sm'} ${BTN[variant]} ${className}`}
    {...rest}
  >
    {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
    {children}
  </button>
);

const TONES = {
  ok: 'bg-emerald-50 text-emerald-700', bad: 'bg-red-50 text-red-700', warn: 'bg-amber-50 text-amber-700',
  mute: 'bg-slate-100 text-slate-600', info: 'bg-blue-50 text-blue-700',
};
export const Pill = ({ tone = 'mute', children }) => (
  <span className={`inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${TONES[tone]}`}>{children}</span>
);

export const Avatar = ({ name, lg }) => (
  <span aria-hidden="true" className={`flex shrink-0 items-center justify-center rounded-full bg-blue-50 font-bold text-blue-700 ${lg ? 'h-12 w-12 text-base' : 'h-9 w-9 text-[13px]'}`}>
    {(name || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
  </span>
);

export const Segmented = ({ options, value, onChange, label }) => (
  <div role="group" aria-label={label} className="inline-flex w-fit flex-wrap gap-0.5 rounded-[10px] bg-slate-100 p-[3px]">
    {options.map((o) => (
      <button
        key={o.key}
        type="button"
        aria-pressed={value === o.key}
        onClick={() => onChange(o.key)}
        className={`rounded-lg px-3.5 py-1.5 text-[13px] font-semibold ${value === o.key ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
      >
        {o.label}
      </button>
    ))}
  </div>
);

export const Chip = ({ on, className = '', children, ...rest }) => (
  <button
    type="button"
    aria-pressed={!!on}
    className={`rounded-full border px-3 py-1.5 text-[13px] font-semibold disabled:opacity-45 disabled:cursor-not-allowed ${on ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-100'} ${className}`}
    {...rest}
  >
    {children}
  </button>
);

export const PeriodBar = ({ title, period, onChange, note, week = true }) => (
  <div className={`${card} flex flex-wrap items-center gap-x-4 gap-y-2.5 px-4 py-2.5`}>
    <span className={cap}>{title}</span>
    <Segmented label={title} options={week ? PERIODS : PERIODS.filter((p) => p.key !== 'week')} value={period.key} onChange={(key) => onChange({ ...period, key })} />
    {period.key === 'custom' && (
      <span className="flex items-center gap-2">
        <input type="date" aria-label="From date" className={`${field} !h-9 !w-40`} value={period.from} onChange={(e) => onChange({ ...period, from: e.target.value })} />
        <span className="text-[13px] text-slate-500">to</span>
        <input type="date" aria-label="To date" className={`${field} !h-9 !w-40`} value={period.to} onChange={(e) => onChange({ ...period, to: e.target.value })} />
      </span>
    )}
    <span className="text-[13px] text-slate-500">{periodLabel(period)}{note ? ` · ${note}` : ''}</span>
  </div>
);

export const Stat = ({ label, value, note, color = 'text-slate-900' }) => (
  <div>
    <div className={cap}>{label}</div>
    <div className={`mt-1 text-lg font-bold tabular-nums ${color}`}>{value}</div>
    {note && <div className="text-xs text-slate-500">{note}</div>}
  </div>
);

export const Spinner = () => (
  <div className="flex h-64 items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-blue-600" /></div>
);

// Focus trap + Esc. Only the top-most overlay reacts.
const stack = [];
const useOverlay = (onClose) => {
  const ref = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const me = {};
    stack.push(me);
    const opener = document.activeElement;
    ref.current?.focus();
    const onKey = (e) => {
      if (stack[stack.length - 1] !== me) return;
      if (e.key === 'Escape') { e.preventDefault(); close.current(); }
      if (e.key !== 'Tab') return;
      const els = [...(ref.current?.querySelectorAll('button, [href], input, select, textarea') || [])].filter((el) => !el.disabled);
      if (!els.length) return;
      const first = els[0];
      const last = els[els.length - 1];
      const inside = ref.current.contains(document.activeElement) && document.activeElement !== ref.current;
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      stack.splice(stack.indexOf(me), 1);
      opener?.focus?.();
    };
  }, []);
  return ref;
};

export const Dialog = ({ title, onClose, children, footer, width = 'max-w-md', bare }) => {
  const ref = useOverlay(onClose);
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/45 p-4">
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={`${card} ${width} flex max-h-[92vh] w-full flex-col overflow-hidden shadow-2xl outline-none`}>
        <div className={`overflow-y-auto ${bare ? '' : 'p-5'}`}>
          {!bare && <h3 className="mb-2 text-base font-semibold text-slate-900">{title}</h3>}
          {children}
        </div>
        {footer && <div className="flex flex-wrap justify-end gap-2.5 border-t border-slate-200 px-5 py-3.5">{footer}</div>}
      </div>
    </div>
  );
};

export const Confirm = ({ title, body, okLabel, cancelLabel = 'Cancel', variant = 'primary', onOk, onCancel }) => {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const ok = async () => {
    setBusy(true);
    try { await onOk(); } finally { if (alive.current) setBusy(false); }
  };
  return (
    <Dialog
      title={title}
      onClose={onCancel}
      footer={<><Btn onClick={onCancel}>{cancelLabel}</Btn><Btn variant={variant} busy={busy} onClick={ok}>{okLabel}</Btn></>}
    >
      <div className="text-sm leading-relaxed text-slate-600">{body}</div>
    </Dialog>
  );
};

export const Drawer = ({ title, sub, onClose, children, footer }) => {
  const ref = useOverlay(onClose);
  const [shown, setShown] = useState(false);
  useEffect(() => { requestAnimationFrame(() => setShown(true)); }, []);
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} aria-hidden="true" />
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={`relative flex h-full w-full max-w-md flex-col bg-white shadow-2xl outline-none transition-transform duration-200 ${shown ? 'translate-x-0' : 'translate-x-6'}`}>
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">{title}</h2>
            {sub && <p className="text-[13px] text-slate-500">{sub}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"><X className="w-5 h-5" /></button>
        </div>
        <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex gap-2.5 border-t border-slate-200 px-5 py-3.5 [&>*]:flex-1">{footer}</div>}
      </div>
    </div>
  );
};

export const Menu = ({ trigger, items }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative inline-block text-left" onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      {trigger({ open, toggle: () => setOpen((v) => !v) })}
      {open && (
        <>
          <button type="button" aria-label="Close menu" tabIndex={-1} onClick={() => setOpen(false)} className="fixed inset-0 z-20 cursor-default" />
          <div className="absolute right-0 top-full z-30 mt-1 w-56 rounded-[10px] border border-slate-200 bg-white p-1 shadow-xl">
            {items.filter(Boolean).map((it) => (
              <button
                key={it.label}
                type="button"
                onClick={() => { setOpen(false); it.onClick(); }}
                className={`block w-full rounded-md px-3 py-2 text-left text-[13px] hover:bg-slate-100 ${it.danger ? 'text-red-700' : 'text-slate-700'}`}
              >
                {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
};

export const useToast = () => {
  const [toast, setToast] = useState(null);
  const timer = useRef();
  const show = useCallback((msg, type = 'success') => {
    clearTimeout(timer.current);
    setToast({ msg, type });
    timer.current = setTimeout(() => setToast(null), 3500);
  }, []);
  const node = toast && (
    <div role="status" className={`fixed left-1/2 top-5 z-[90] -translate-x-1/2 rounded-[10px] px-4 py-2.5 text-sm text-white shadow-lg ${toast.type === 'error' ? 'bg-red-600' : 'bg-slate-900'}`}>
      {toast.msg}
    </div>
  );
  return [node, show];
};
