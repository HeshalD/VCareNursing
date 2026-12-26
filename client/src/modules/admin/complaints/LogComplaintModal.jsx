// "Log complaint for client" — for complaints received by phone, WhatsApp or at the desk.
// Opened from the complaints inbox, the client detail page or the booking detail page
// (pass `client` to skip the client picker).
import React, { useEffect, useState } from 'react';
import { X, Search, Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';
import ComplaintForm from '../../../components/complaints/ComplaintForm';

// `initial` prefills the form (booking, staff, subject, description) — used when
// raising a complaint from a low-rated review.
export default function LogComplaintModal({ client: presetClient = null, initial = null, onClose, onCreated }) {
  const [client, setClient] = useState(presetClient);
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [options, setOptions] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (client) return undefined;
    if (q.trim().length < 2) { setResults([]); return undefined; }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiClient.getAllClients({ search: q.trim(), limit: 10 });
        setResults(res.data || []);
      } catch { setResults([]); } finally { setSearching(false); }
    }, 300);
    return () => clearTimeout(t);
  }, [q, client]);

  useEffect(() => {
    if (!client) { setOptions(null); return; }
    setOptions(null);
    apiClient.getAdminComplaintLinkOptions(client.client_profile_id)
      .then((r) => setOptions(r.data))
      .catch(() => setOptions({}));
  }, [client]);

  const submit = async (fd) => {
    setSubmitting(true);
    setError('');
    try {
      fd.append('client_profile_id', client.client_profile_id);
      const res = await apiClient.createComplaintOnBehalf(fd);
      onCreated?.(res.data);
    } catch (err) {
      setError(err.message || 'Could not log the complaint.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 px-4 py-10">
      <div className="w-full max-w-3xl rounded-2xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <h2 className="text-lg font-semibold text-slate-900">Log complaint for a client</h2>
          <button onClick={onClose} aria-label="Close"><X className="w-5 h-5 text-slate-400 hover:text-slate-600" /></button>
        </div>
        <div className="p-6 space-y-5">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">Client <span className="text-red-500">*</span></label>
            {client ? (
              <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                <span className="text-sm text-slate-900">
                  <span className="font-medium">{client.full_name}</span>
                  {client.client_code && <span className="ml-2 font-mono text-xs text-slate-500">{client.client_code}</span>}
                </span>
                {!presetClient && <button onClick={() => { setClient(null); setQ(''); }} className="text-xs text-blue-700 hover:underline">Change</button>}
              </div>
            ) : (
              <div className="relative">
                <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                <input
                  autoFocus
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Search by name, phone or client code"
                  className="w-full rounded-lg border border-slate-300 pl-9 pr-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
                />
                {searching && <Loader2 className="absolute right-3 top-2.5 w-4 h-4 animate-spin text-slate-400" />}
                {results.length > 0 && (
                  <ul className="absolute z-10 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                    {results.map((r) => (
                      <li key={r.client_profile_id}>
                        <button onClick={() => setClient(r)} className="w-full px-3 py-2 text-left text-sm hover:bg-slate-50">
                          <span className="font-medium text-slate-900">{r.full_name}</span>
                          <span className="ml-2 text-xs text-slate-500">{r.client_code} · {r.mobile_number}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {client && (!options ? (
            <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div>
          ) : (
            <ComplaintForm options={options} initial={initial} adminMode onSubmit={submit} submitting={submitting} error={error} onCancel={onClose} />
          ))}
        </div>
      </div>
    </div>
  );
}
