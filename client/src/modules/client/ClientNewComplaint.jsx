import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Loader2 } from 'lucide-react';
import apiClient from '../../api/api';
import ComplaintForm from '../../components/complaints/ComplaintForm';
import { fmtDateTime } from '../../constants/complaintCategories';

const ClientNewComplaint = () => {
  const navigate = useNavigate();
  const [options, setOptions] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);

  useEffect(() => {
    apiClient.getComplaintLinkOptions()
      .then((res) => setOptions(res.data))
      .catch((err) => { setLoadError(err.message || 'Could not load your bookings.'); setOptions({}); });
  }, []);

  const submit = async (fd) => {
    setSubmitting(true);
    setError('');
    try {
      const res = await apiClient.createComplaint(fd);
      setDone(res.data);
      window.scrollTo({ top: 0 });
    } catch (err) {
      setError(err.message || 'Could not submit your complaint.');
    } finally {
      setSubmitting(false);
    }
  };

  if (done) {
    return (
      <div className="max-w-xl mx-auto px-4 py-16 text-center">
        <CheckCircle2 className="w-14 h-14 text-emerald-500 mx-auto" />
        <h1 className="mt-4 text-2xl font-semibold text-slate-900">Complaint submitted</h1>
        <p className="mt-2 text-slate-600">Your reference: <span className="font-mono font-semibold text-slate-900">{done.complaint_code}</span></p>
        <p className="mt-1 text-slate-600">We&apos;ll reply by <span className="font-medium">{fmtDateTime(done.sla_due_at)}</span>.</p>
        {done.priority === 'URGENT' && (
          <p className="mt-3 text-sm text-red-700">This has been marked urgent and senior management has been notified.</p>
        )}
        <div className="mt-8 flex justify-center gap-3">
          <Link to={`/client/complaints/${done.complaint_code}`} className="rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700">View complaint</Link>
          <Link to="/client/complaints" className="rounded-lg border border-slate-300 px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50">Back to complaints</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-4 py-6">
      <Link to="/client/complaints" className="inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900">
        <ArrowLeft className="w-4 h-4" /> Complaints
      </Link>
      <h1 className="mt-3 text-2xl font-semibold text-slate-900">New complaint</h1>
      {loadError && <p className="mt-2 text-sm text-amber-700">{loadError} You can still submit without linking a booking.</p>}
      <div className="mt-6 rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
        {!options ? (
          <div className="flex justify-center py-12"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div>
        ) : (
          <ComplaintForm options={options} onSubmit={submit} submitting={submitting} error={error} onCancel={() => navigate('/client/complaints')} />
        )}
      </div>
    </div>
  );
};

export default ClientNewComplaint;
