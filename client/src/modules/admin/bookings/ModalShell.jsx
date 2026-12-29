// Plain window frame shared by the closed-booking windows.
import React from 'react';
import { AlertTriangle, Info, X } from 'lucide-react';

export default function ModalShell({ title, subtitle, onClose, busy = false, width = 'max-w-[640px]', footer, children }) {
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label={title} className={`flex max-h-[90vh] w-full flex-col rounded-lg border border-slate-200 bg-white text-slate-900 shadow-2xl ${width}`}>
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <div className="text-[17px] font-semibold">{title}</div>
            {subtitle && <div className="mt-1 text-[13px] text-slate-600">{subtitle}</div>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="rounded p-1 text-slate-500 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"><X className="h-5 w-5" /></button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4 text-sm [&>*]:flex-none">{children}</div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3.5">{footer}</div>
      </div>
    </div>
  );
}

export function Blocks({ items, title = "Can't save this" }) {
  if (!items?.length) return null;
  return (
    <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-800">
      <div className="mb-1 flex items-center gap-1.5 font-semibold"><AlertTriangle className="h-4 w-4" />{title}</div>
      <ul className="list-disc pl-5">{items.map((b) => <li key={b}>{b}</li>)}</ul>
    </div>
  );
}

export function Notices({ items }) {
  if (!items?.length) return null;
  return (
    <ul className="flex flex-col gap-1 text-[13px] text-amber-800">
      {items.map((n) => <li key={n} className="flex gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 flex-none" />{n}</li>)}
    </ul>
  );
}

export function ErrorNote({ children }) {
  return children ? <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{children}</div> : null;
}

export function ReasonField({ value, onChange, placeholder }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-bold uppercase tracking-wide text-slate-500">Reason</span>
      <textarea value={value} onChange={(e) => onChange(e.target.value)} rows={2} placeholder={placeholder}
        className="rounded-md border border-slate-300 px-2.5 py-2 text-sm outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" />
    </label>
  );
}
