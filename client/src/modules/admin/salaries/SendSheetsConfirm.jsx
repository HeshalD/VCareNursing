import React, { useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { useDialogA11y, btn, cx } from './drawerUi';

// "Send N salary sheets?" confirm. Fixed flex container (no transforms): pointer-events-none on the
// wrapper, pointer-events-auto on the card, so the scrim button stays the click-away target.
export default function SendSheetsConfirm({ sheetCount, staffNames, sending, onCancel, onConfirm }) {
  const ref = useRef(null);
  useDialogA11y(ref, onCancel);
  const shown = staffNames.slice(0, 5).join(', ') + (staffNames.length > 5 ? ' and others' : '');

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 pointer-events-none">
      <button type="button" aria-label="Cancel" tabIndex={-1} onClick={onCancel} className="fixed inset-0 bg-slate-900/35 cursor-default pointer-events-auto" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Send salary sheets"
        tabIndex={-1}
        className="relative pointer-events-auto bg-white rounded-2xl w-full max-w-[440px] p-[22px] shadow-2xl outline-none"
      >
        <h2 className="text-base font-semibold text-slate-900">Send {sheetCount} salary sheet{sheetCount === 1 ? '' : 's'}?</h2>
        <p className="text-[13px] text-slate-500 mt-1.5 leading-relaxed">
          They go to {staffNames.length} staff by WhatsApp and SMS. Anyone already sent a sheet is skipped.
        </p>
        <p className="mt-3 text-[13px] text-slate-700 leading-relaxed">{shown}</p>
        <div className="flex gap-2.5 justify-end mt-[18px]">
          <button type="button" onClick={onCancel} disabled={sending} className={cx(btn.base, btn.outline)}>Cancel</button>
          <button type="button" onClick={onConfirm} disabled={sending} className={cx(btn.base, btn.primary)}>
            {sending && <Loader2 className="w-4 h-4 animate-spin" />}
            {sending ? 'Sending…' : 'Send now'}
          </button>
        </div>
      </div>
    </div>
  );
}
