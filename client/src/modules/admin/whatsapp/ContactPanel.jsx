import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import {
  CONTACT_LABEL, CONTACT_PILL, PILL, avatarColour, clockTime, contactPath, conversationTitle,
  dayLabel, durationLabel, initialsOf, serverNow, windowInfo,
} from './waUtils';

const PAY = {
  UNPAID: ['Unpaid', 'mute'],
  PART: ['Partially paid', 'warn'],
  FULL: ['Paid', 'ok'],
  OVER: ['Overpaid', 'info'],
};

const money = (n) => `LKR ${Number(n || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const Cap = ({ children }) => <p className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-1.5">{children}</p>;

// Client quotations with a balance still owed. Uses /quotes/list?client_id=… (needs VIEW_QUOTATIONS);
// without that permission, or on any error, the block is simply not shown.
const useOpenQuotes = (conversation) => {
  const clientId = conversation.contact_type === 'CLIENT' ? conversation.contact_id : null;
  const [quotes, setQuotes] = useState([]);
  useEffect(() => {
    if (!clientId) return undefined;
    let live = true;
    apiClient.listQuotations({ client_id: clientId, page_size: 25, sort: 'date', dir: 'desc' })
      .then((res) => {
        if (!live) return;
        const rows = Array.isArray(res?.data) ? res.data : [];
        setQuotes(rows.filter((q) => Number(q.rem) > 0.01 && q.effective_status !== 'REJECTED'));
      })
      .catch(() => live && setQuotes([]));
    return () => { live = false; };
  }, [clientId]);
  return clientId ? quotes : [];
};

const ContactPanel = ({ conversation }) => {
  const quotes = useOpenQuotes(conversation);
  const link = contactPath(conversation);
  const known = conversation.contact_type && conversation.contact_type !== 'UNKNOWN' && conversation.contact_id;
  const w = windowInfo(conversation);
  const lastIn = conversation.last_inbound_at;

  let closes = 'Window closed. Use a template to reach them.';
  if (w.open) {
    const today = new Date(serverNow()).toDateString() === w.expiresAt.toDateString();
    closes = `Window closes ${today ? 'today' : 'tomorrow'} at ${clockTime(w.expiresAt.toISOString())}, in ${durationLabel(w.msLeft)}.`;
  }

  return (
    <aside className="w-[290px] flex-shrink-0 border-l border-slate-200 overflow-y-auto px-[18px] pt-[18px] pb-6 flex flex-col gap-[18px]" aria-label="Contact details">
      <div className="text-center">
        <span className={`inline-flex items-center justify-center w-16 h-16 rounded-full text-white text-[22px] font-bold ${avatarColour(conversation)}`}>
          {initialsOf(conversation)}
        </span>
        <p className="text-base font-semibold text-slate-900 mt-2.5 break-words">{conversationTitle(conversation)}</p>
        <p className="text-[13px] text-slate-500">{formatMobileNumber(conversation.phone_e164)}</p>
        {conversation.wa_profile_name && conversation.display_name && conversation.wa_profile_name !== conversation.display_name && (
          <p className="text-xs text-slate-400 mt-0.5">WhatsApp name: {conversation.wa_profile_name}</p>
        )}
        <span className={`inline-flex mt-2 px-2.5 py-0.5 rounded-full text-xs font-semibold ${PILL[known ? CONTACT_PILL[conversation.contact_type] || 'mute' : 'mute']}`}>
          {known ? CONTACT_LABEL[conversation.contact_type] || conversation.contact_type : 'Unknown'}
        </span>
      </div>

      {known && link ? (
        <Link to={link} className="inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-lg border border-slate-300 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-100">
          Open {(CONTACT_LABEL[conversation.contact_type] || 'contact').toLowerCase()} profile <ExternalLink className="w-3.5 h-3.5" />
        </Link>
      ) : (
        // Contacts are linked automatically by phone number (see utils/waStore); there's no manual
        // linking endpoint yet, so this box explains it rather than offering a button.
        <div className="border border-dashed border-slate-300 rounded-[10px] p-3 text-[13px] text-slate-500">
          Not linked to a client or staff member yet. It links automatically once this number is saved on a client or staff profile.
        </div>
      )}

      <div>
        <Cap>Reply window</Cap>
        <p className="text-[13px] text-slate-700 leading-relaxed">
          Last message from them: <b>{lastIn ? `${dayLabel(lastIn)}, ${clockTime(lastIn)}` : 'Never'}</b>
          <br />
          {closes}
        </p>
      </div>

      {quotes.length > 0 && (
        <div>
          <Cap>Open quotations</Cap>
          <div className="space-y-2">
            {quotes.map((q) => {
              const [label, tone] = PAY[q.pay_status] || PAY.UNPAID;
              return (
                <Link key={q.quote_id} to={`/admin/quotations/${q.quote_id}`} className="block border border-slate-200 rounded-[10px] bg-white px-3 py-2.5 hover:bg-slate-50">
                  <span className="flex justify-between items-center gap-2">
                    <b className="text-[13px] text-blue-700 truncate">{q.estimate_number || `Quotation #${q.quote_id}`}</b>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap ${PILL[tone]}`}>{label}</span>
                  </span>
                  <span className="block text-xs text-slate-500 mt-1">Remaining {money(q.rem)}</span>
                </Link>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
};

export default ContactPanel;
