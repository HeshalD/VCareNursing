import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowDown, Send, Paperclip, X, Loader2, LayoutTemplate, Lock, PanelRight } from 'lucide-react';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import MessageBubble from './MessageBubble';
import {
  CONTACT_LABEL, PILL, avatarColour, conversationTitle, dayLabel, initialsOf, isSameDay, windowInfo, windowPill,
} from './waUtils';

const GROUP_MS = 5 * 60 * 1000;
const MAX_COMPOSER_PX = 120; // about 5 lines

// Messages a failed bubble can be re-sent from: our own optimistic ones (exact payload kept),
// or a stored plain-text message. Stored media can't be re-sent: the file isn't in the browser.
const canRetry = (m) => m.direction === 'OUT' && m.status === 'failed' && (m.local ? !!m.payload : m.msg_type === 'text' && !!m.body);

// props added in the redesign (all optional): initialUnread (unread count captured when the chat was
// opened, for the divider), panelOpen/onTogglePanel (contact panel), onRetry(msg).
const ChatThread = ({
  conversation, messages, hasMore, loading, loadingOlder, templates, canReply,
  onLoadOlder, onSend, onOpenTemplate, onBack, initialUnread = 0, panelOpen, onTogglePanel, onRetry,
}) => {
  const [text, setText] = useState('');
  const [file, setFile] = useState(null);
  const [error, setError] = useState('');
  const [, setTick] = useState(0);
  const [newBelow, setNewBelow] = useState(false);
  const [atBottom, setAtBottom] = useState(true); // mirrors stickToBottom for rendering
  const [divider, setDivider] = useState(undefined); // { id, count } | null once decided
  const listRef = useRef(null);
  const fileRef = useRef(null);
  const inputRef = useRef(null);
  const stickToBottom = useRef(true);
  const prevFirstId = useRef(null);
  const prevHeight = useRef(0);

  // Re-evaluate the reply window every 30s so the pill, banner and composer flip when it closes.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);

  // Unread divider: decided once, on the first loaded page, from the count captured at open.
  // Later arrivals don't move it. (State adjusted during render, as React recommends for derived state.)
  if (divider === undefined && !loading) {
    const inbound = messages.filter((m) => m.direction === 'IN');
    if (!initialUnread || !inbound.length) {
      setDivider(null);
    } else {
      setDivider({ id: inbound[Math.max(inbound.length - initialUnread, 0)].message_id, count: initialUnread });
    }
  }

  // "New messages" pill: a message landed at the bottom while the admin is scrolled up.
  // (An optimistic "tmp-" message being swapped for the server copy isn't news.)
  const lastId = messages[messages.length - 1]?.message_id || null;
  const [trackedLastId, setTrackedLastId] = useState(lastId);
  if (lastId !== trackedLastId) {
    setTrackedLastId(lastId);
    if (!atBottom && trackedLastId && !String(trackedLastId).startsWith('tmp-')) setNewBelow(true);
  }

  // Keep the newest message in view, but leave the scroll alone while the admin reads history;
  // when an older page is prepended, hold the current messages steady instead of jumping.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const firstId = messages[0]?.message_id;
    if (prevFirstId.current && firstId !== prevFirstId.current && prevHeight.current) {
      el.scrollTop = el.scrollHeight - prevHeight.current;
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
      // Images and layout settle a frame later; land on the newest message again.
      requestAnimationFrame(() => { if (stickToBottom.current) el.scrollTop = el.scrollHeight; });
    }
    prevFirstId.current = firstId;
    prevHeight.current = el.scrollHeight;
  }, [messages, loading]);

  // Composer grows with its content up to ~5 lines, then scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_COMPOSER_PX)}px`;
  }, [text]);

  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    stickToBottom.current = true;
    setAtBottom(true);
    setNewBelow(false);
  };

  const win = windowInfo(conversation);
  const pill = windowPill(conversation);
  const contactLabel = CONTACT_LABEL[conversation.contact_type] || 'Unknown contact';

  // Messages grouped into day sections (so each day chip sticks only while its day is on screen),
  // with each bubble marked compact when it continues the previous sender's run.
  const days = useMemo(() => {
    const out = [];
    messages.forEach((m, i) => {
      const p = messages[i - 1];
      const newDay = !p || !isSameDay(p.created_at, m.created_at);
      if (newDay) out.push({ key: m.message_id, label: dayLabel(m.created_at), items: [] });
      const atDivider = divider?.id === m.message_id;
      const compact = !newDay && !atDivider
        && p.direction === m.direction
        && String(p.sent_by_user_id || '') === String(m.sent_by_user_id || '')
        && Math.abs(new Date(m.created_at) - new Date(p.created_at)) <= GROUP_MS;
      out[out.length - 1].items.push({ m, compact, atDivider });
    });
    return out;
  }, [messages, divider]);

  const submit = () => {
    const body = text.trim();
    if (!body && !file) return;
    if (body.length > 4096) { setError('Messages are limited to 4,096 characters.'); return; }
    setError('');
    stickToBottom.current = true;
    setAtBottom(true);
    setNewBelow(false);
    // The page shows the message straight away as "Sending…" and marks it failed on error.
    onSend({ text: body, file });
    setText('');
    setFile(null);
    if (fileRef.current) fileRef.current.value = '';
    inputRef.current?.focus();
  };

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Header */}
      <div className="px-4 py-2.5 border-b border-slate-200 bg-white flex items-center gap-3 flex-wrap">
        <button type="button" onClick={onBack} className="md:hidden p-1.5 -ml-1.5 rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Back to conversations">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <span className={`inline-flex items-center justify-center w-[38px] h-[38px] rounded-full text-white text-[13px] font-bold flex-shrink-0 ${avatarColour(conversation)}`}>
          {initialsOf(conversation)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold text-slate-900 truncate">{conversationTitle(conversation)}</p>
          <p className="text-xs text-slate-500 truncate">{formatMobileNumber(conversation.phone_e164)} · {contactLabel}</p>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${PILL[pill.tone]}`}
          title={win.neverMessaged ? 'This person has not messaged us yet.' : 'WhatsApp allows free-form replies for 24 hours after their last message.'}
        >
          <span className={`w-2 h-2 rounded-full ${pill.dot}`} />
          {pill.label}
        </span>
        {onTogglePanel && (
          <button
            type="button"
            onClick={onTogglePanel}
            aria-label="Contact details"
            aria-pressed={!!panelOpen}
            title="Contact details"
            className={`hidden lg:inline-flex items-center justify-center w-9 h-9 rounded-lg ${panelOpen ? 'bg-blue-50 text-blue-700' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'}`}
          >
            <PanelRight className="w-[18px] h-[18px]" />
          </button>
        )}
      </div>

      {/* Messages */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
            stickToBottom.current = near;
            setAtBottom(near);
            if (near && newBelow) setNewBelow(false);
          }}
          className="h-full overflow-y-auto px-3 sm:px-[22px] py-4 bg-slate-100"
        >
          {hasMore && (
            <div className="flex justify-center pb-2">
              <button type="button" onClick={onLoadOlder} disabled={loadingOlder} className="text-xs font-semibold text-blue-700 bg-white border border-slate-200 rounded-full px-3 py-1 hover:bg-blue-50 disabled:opacity-50">
                {loadingOlder ? 'Loading…' : 'Load older messages'}
              </button>
            </div>
          )}
          {loading ? (
            <div className="py-16 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-blue-600" /></div>
          ) : messages.length === 0 ? (
            <p className="py-16 text-center text-sm text-slate-500">No messages yet.</p>
          ) : (
            days.map((day) => (
              <section key={day.key}>
                <div className="sticky top-0 z-10 flex justify-center mt-3 mb-2 pointer-events-none">
                  <span className="bg-white border border-slate-200 rounded-full px-3 py-0.5 text-xs font-semibold text-slate-500">{day.label}</span>
                </div>
                {day.items.map(({ m, compact, atDivider }) => (
                  <React.Fragment key={m.message_id}>
                    {atDivider && (
                      <div className="flex items-center gap-2.5 mt-3 mb-1.5" role="separator">
                        <div className="flex-1 h-px bg-red-300" />
                        <span className="text-xs font-bold text-red-700">{divider.count} unread {divider.count === 1 ? 'message' : 'messages'}</span>
                        <div className="flex-1 h-px bg-red-300" />
                      </div>
                    )}
                    <MessageBubble
                      msg={m}
                      templates={templates}
                      compact={compact}
                      onRetry={canReply && onRetry && canRetry(m) ? () => { stickToBottom.current = true; onRetry(m); } : undefined}
                      onUseTemplate={canReply && m.direction === 'OUT' && m.status === 'failed' ? onOpenTemplate : undefined}
                    />
                  </React.Fragment>
                ))}
              </section>
            ))
          )}
        </div>
        {newBelow && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-blue-600 text-white text-[13px] font-semibold shadow-lg hover:bg-blue-700"
          >
            New messages <ArrowDown className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Composer */}
      <div className="border-t border-slate-200 bg-white px-4 py-3">
        {!canReply ? (
          <p className="flex items-center gap-2 text-sm text-slate-500 px-1"><Lock className="w-4 h-4" /> You don't have permission to reply.</p>
        ) : !win.open ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] bg-amber-50 border border-amber-200 px-3.5 py-2.5">
            <p className="text-[13px] text-amber-900 max-w-[560px]">
              <strong>The 24-hour reply window is closed.</strong>{' '}
              {win.neverMessaged ? 'This person has not messaged us yet, so only an approved template can start the chat.' : 'WhatsApp only allows an approved template message now.'}
            </p>
            <button type="button" onClick={onOpenTemplate} className="inline-flex items-center gap-1.5 h-9 px-3.5 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg">
              <LayoutTemplate className="w-4 h-4" /> Send template
            </button>
          </div>
        ) : (
          <>
            {file && (
              <div className="inline-flex items-center gap-2 text-[13px] text-slate-700 bg-slate-100 rounded-lg pl-2.5 pr-1 py-1 mb-2 max-w-full">
                <Paperclip className="w-4 h-4 text-slate-500 flex-shrink-0" />
                <span className="truncate">{file.name}</span>
                <button type="button" onClick={() => { setFile(null); if (fileRef.current) fileRef.current.value = ''; }} className="w-6 h-6 inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-200 hover:text-slate-900" aria-label="Remove attachment">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}
            <div className="flex items-end gap-2">
              <input ref={fileRef} type="file" className="hidden" onChange={(e) => setFile(e.target.files?.[0] || null)} />
              <button type="button" onClick={() => fileRef.current?.click()} className="w-9 h-[42px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900" title="Attach a file" aria-label="Attach a file">
                <Paperclip className="w-5 h-5" />
              </button>
              <button type="button" onClick={onOpenTemplate} className="w-9 h-[42px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900" title="Send a template" aria-label="Send a template">
                <LayoutTemplate className="w-5 h-5" />
              </button>
              <textarea
                ref={inputRef}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={onKeyDown}
                rows={1}
                maxLength={4096}
                aria-label="Message"
                placeholder={file ? 'Add a caption (optional)' : 'Type a message'}
                className="flex-1 min-w-0 resize-none min-h-[42px] px-3 py-2.5 text-sm leading-5 text-slate-900 border border-slate-300 rounded-[10px] outline-none focus:border-blue-600 focus:ring-[3px] focus:ring-blue-100"
              />
              <button
                type="button"
                onClick={submit}
                disabled={!text.trim() && !file}
                className="inline-flex items-center gap-1.5 h-[42px] px-[18px] rounded-lg text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Send className="w-4 h-4" /> Send
              </button>
            </div>
            <p className="text-xs text-slate-500 mt-1.5">Enter to send. Shift+Enter for a new line.</p>
          </>
        )}
        {error && <div role="alert" className="mt-2 bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded-lg text-sm">{error}</div>}
      </div>
    </div>
  );
};

export default ChatThread;
