import React from 'react';
import { Check, CheckCheck, AlertCircle, FileText, ExternalLink, Image as ImageIcon, MapPin, Paperclip, Clock } from 'lucide-react';
import { clockTime, mapsLink, templateText } from './waUtils';

const Ticks = ({ status }) => {
  if (status === 'sending') return <span className="inline-flex items-center gap-0.5"><Clock className="w-3 h-3" /> Sending…</span>;
  if (status === 'failed') return <AlertCircle className="w-3.5 h-3.5 text-red-500" aria-label="Failed" />;
  if (status === 'read') return <CheckCheck className="w-4 h-4 text-sky-600" aria-label="Read" />;
  if (status === 'delivered') return <CheckCheck className="w-4 h-4 text-slate-400" aria-label="Delivered" />;
  return <Check className="w-3.5 h-3.5 text-slate-400" aria-label="Sent" />;
};

const Media = ({ msg }) => {
  const { msg_type: type, media_url: url, media_filename: name, media_mime: mime } = msg;
  if (msg.local) {
    // Optimistic upload: nothing to show from the server yet.
    return (
      <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-900/5 text-[13px] font-semibold text-slate-700">
        <Paperclip className="w-4 h-4 text-slate-500 flex-shrink-0" />
        <span className="truncate">{name || 'Attachment'}</span>
      </div>
    );
  }
  if (!url) {
    // Inbound media whose download from Meta failed (media_id kept so it can be retried).
    return (
      <p className="flex items-center gap-1.5 text-xs italic text-slate-500">
        <ImageIcon className="w-3.5 h-3.5" /> {type === 'template' ? 'Attachment unavailable' : `This ${type} could not be loaded`}
      </p>
    );
  }
  if (type === 'image' || type === 'sticker' || mime?.startsWith('image/')) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer">
        <img src={url} alt={name || 'Image'} loading="lazy" className="rounded-lg max-h-72 max-w-full object-cover" />
      </a>
    );
  }
  if (type === 'video') return <video src={url} controls preload="metadata" className="rounded-lg max-h-72 max-w-full" />;
  if (type === 'audio') return <audio src={url} controls preload="metadata" className="max-w-full" />;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-900/5 hover:bg-slate-900/10 text-[13px] font-semibold text-slate-700"
    >
      <FileText className="w-[18px] h-[18px] text-slate-500 flex-shrink-0" />
      <span className="truncate">{name || 'Document'}</span>
      <ExternalLink className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
    </a>
  );
};

// compact: continues a group from the same sender (tighter gap, no sender label).
// onRetry / onUseTemplate: shown on failed outbound messages.
const MessageBubble = ({ msg, templates, compact = false, onRetry, onUseTemplate }) => {
  const out = msg.direction === 'OUT';
  const isTemplate = msg.msg_type === 'template';
  const isReaction = msg.msg_type === 'reaction';
  const isLocation = msg.msg_type === 'location';
  const failed = msg.status === 'failed';
  const text = isReaction ? null : isTemplate ? templateText(msg, templates) : msg.body;
  const hasMedia = !!msg.media_url || (msg.local && !!msg.media_filename) || (!isTemplate && ['image', 'video', 'audio', 'document', 'sticker'].includes(msg.msg_type));
  const maps = isLocation ? mapsLink(msg.body) : null;
  const sender = msg.sent_by_user_id ? (msg.sent_by_name || 'Admin') : 'Automated';

  const tone = failed
    ? 'bg-red-50 shadow-[inset_3px_0_0_#dc2626]'
    : out ? 'bg-emerald-100' : 'bg-white border border-slate-200';

  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'} ${compact ? 'mt-0.5' : 'mt-2.5'}`}>
      <div className={`max-w-[85%] sm:max-w-[70%] min-w-0 rounded-2xl px-3 pt-2 pb-1.5 ${out ? 'rounded-br-sm' : 'rounded-bl-sm'} ${tone}`}>
        {out && !compact && <p className="text-[11px] font-bold text-slate-600 mb-0.5">{sender}</p>}
        {isTemplate && (
          <p className="text-[11px] font-bold uppercase tracking-wide text-emerald-700 mb-1">Template · {msg.template_name}</p>
        )}
        {hasMedia && <div className="mb-1.5"><Media msg={msg} /></div>}
        {isLocation && (
          maps ? (
            <a href={maps} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 px-3 py-2 mb-1.5 rounded-lg bg-slate-900/5 hover:bg-slate-900/10 text-[13px] font-semibold text-blue-700">
              <MapPin className="w-[18px] h-[18px] text-red-600 flex-shrink-0" /> Open in Maps
            </a>
          ) : <MapPin className="w-4 h-4 text-red-600 mb-1" />
        )}
        {isReaction && (
          <p className="text-sm text-slate-700">
            <span className="text-[22px] align-middle mr-1">{msg.body || '👍'}</span>
            {out ? 'Reacted to a message' : 'reacted to a message'}
          </p>
        )}
        {text ? (
          <p className="text-sm leading-[1.45] text-slate-900 whitespace-pre-wrap break-words">{text}</p>
        ) : (
          !hasMedia && !isReaction && !isLocation && <p className="text-xs italic text-slate-500">[{msg.msg_type}]</p>
        )}
        {failed && (
          <>
            <p className="mt-1.5 text-xs text-red-700">Not delivered.{msg.error_message ? ` ${msg.error_message}` : ''}</p>
            {(onRetry || onUseTemplate) && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {onRetry && (
                  <button type="button" onClick={onRetry} className="h-[30px] px-2.5 text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100">Retry</button>
                )}
                {onUseTemplate && (
                  <button type="button" onClick={onUseTemplate} className="h-[30px] px-2.5 text-[13px] font-semibold text-blue-700 rounded-lg hover:bg-blue-50">Send a template instead</button>
                )}
              </div>
            )}
          </>
        )}
        <div className="mt-1 flex items-center justify-end gap-1 text-[11px] text-slate-500">
          <span>{clockTime(msg.created_at)}</span>
          {out && <Ticks status={msg.status} />}
        </div>
      </div>
    </div>
  );
};

export default MessageBubble;
