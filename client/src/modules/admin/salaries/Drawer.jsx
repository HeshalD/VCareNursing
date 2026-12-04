import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useDialogA11y } from './drawerUi';

// Right-hand drawer that slides in over about 200ms.
export default function Drawer({ label, title, subtitle, width = 520, onClose, children, footer }) {
  const panelRef = useRef(null);
  const [shown, setShown] = useState(false);
  useDialogA11y(panelRef, onClose);
  useEffect(() => { const id = requestAnimationFrame(() => setShown(true)); return () => cancelAnimationFrame(id); }, []);

  return (
    <>
      <button type="button" aria-label="Close" tabIndex={-1} onClick={onClose} className="fixed inset-0 z-40 bg-slate-900/35 cursor-default" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label || title}
        tabIndex={-1}
        style={{ width: `min(${width}px, 100%)` }}
        className={`fixed top-0 right-0 bottom-0 z-50 bg-white shadow-2xl flex flex-col outline-none transition-all duration-200 ease-out ${shown ? 'translate-x-0 opacity-100' : 'translate-x-6 opacity-0'}`}
      >
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">{title}</h2>
            {subtitle && <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1.5 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100">
            <X className="w-4 h-4" />
          </button>
        </div>
        {children}
        {footer && <div className="mt-auto px-5 py-3.5 border-t border-slate-200 flex gap-2.5">{footer}</div>}
      </div>
    </>
  );
}
