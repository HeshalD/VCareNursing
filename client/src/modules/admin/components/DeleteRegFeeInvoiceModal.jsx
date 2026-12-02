import React, { useState } from 'react';
import { Loader2, X, Trash2 } from 'lucide-react';
import apiClient from '../../../api/api';

// Deletes an unpaid registration fee invoice. Gated by REG_FEE_INVOICE_DELETE at the call site.
const DeleteRegFeeInvoiceModal = ({ invoice, onClose, onDone }) => {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (reason.trim().length < 5) { setError('Enter a reason (at least 5 characters).'); return; }
    try {
      setBusy(true);
      setError('');
      await apiClient.deleteRegFeeInvoice(invoice.invoice_id, reason.trim());
      onDone();
    } catch (err) {
      setError(err?.message || 'Failed to delete the invoice');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/30" onClick={() => { if (!busy) onClose(); }} />
      <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-md border border-slate-200 overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="text-sm font-semibold text-slate-900">Delete registration fee invoice</h2>
          <button onClick={() => { if (!busy) onClose(); }} className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-md transition-colors">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 py-4 space-y-4">
          <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
            This deletes unpaid invoice <b>{invoice.invoice_code}</b> (Rs. {Number(invoice.amount || 0).toLocaleString('en-LK', { minimumFractionDigits: 2 })}),
            the registration fee charge it raised on the client's ledger, and its overdue entry. If it is the client's only open invoice, their registration fee goes back to Pending. This cannot be undone.
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Reason</label>
            <input
              type="text" value={reason} onChange={(e) => { setReason(e.target.value); setError(''); }}
              placeholder="e.g. Invoice raised by mistake"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 outline-none focus:ring-2 focus:ring-blue-100 focus:border-blue-500"
            />
          </div>
          {error && <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-sm text-red-700">{error}</div>}
        </div>
        <div className="flex items-center gap-2 px-5 py-4 border-t border-slate-200 bg-slate-50">
          <button onClick={onClose} disabled={busy} className="flex-1 px-4 py-2 border border-slate-200 text-slate-700 rounded-lg text-sm font-medium hover:bg-slate-100 transition-colors">Cancel</button>
          <button onClick={submit} disabled={busy} className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-red-600 text-white rounded-lg text-sm font-medium hover:bg-red-500 transition-colors disabled:opacity-50">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
            {busy ? 'Deleting…' : 'Delete invoice'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default DeleteRegFeeInvoiceModal;
