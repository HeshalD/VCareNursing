import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Search, Loader2, MessageCircle, Plus, CheckCheck, LayoutTemplate } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import ChatThread from './ChatThread';
import ContactPanel from './ContactPanel';
import TemplateDialog from './TemplateDialog';
import { subscribeWhatsApp, onWhatsAppConnect } from './waSocket';
import {
  CONTACT_LABEL, PILL, avatarColour, conversationTitle, initialsOf, listTime, needsReply, noteServerTime, previewText, serverNow, windowInfo,
} from './waUtils';

const PAGE = 30;

const FILTERS = [
  ['ALL', 'All'],
  ['UNREAD', 'Unread'],
  ['NEEDS', 'Needs reply'],
  ['CLOSED', 'Window closed'],
];

const byNewest = (a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0);

// Inserts/updates one conversation in the list, keeping it sorted newest first.
const upsertConversation = (list, conv) => {
  const rest = list.filter((c) => c.conversation_id !== conv.conversation_id);
  return [conv, ...rest].sort(byNewest);
};

// Merges messages by id (a message can arrive via both the socket and a refetch), oldest first.
const mergeMessages = (existing, incoming) => {
  const map = new Map(existing.map((m) => [m.message_id, m]));
  incoming.forEach((m) => map.set(m.message_id, { ...map.get(m.message_id), ...m }));
  return [...map.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
};

const mediaKind = (file) => {
  const t = file?.type || '';
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  return 'document';
};

const matchesFilter = (c, f) => {
  if (f === 'UNREAD') return c.unread_count > 0;
  if (f === 'NEEDS') return needsReply(c);
  if (f === 'CLOSED') return !windowInfo(c).open;
  return true;
};

const ConversationRow = ({ conv, active, onClick }) => {
  const unread = conv.unread_count > 0;
  const open = windowInfo(conv).open;
  const needs = needsReply(conv);
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-left px-4 py-3 flex gap-3 border-b border-slate-100 transition-colors ${active ? 'bg-blue-50' : 'bg-white hover:bg-slate-50'}`}
    >
      <span className={`w-10 h-10 rounded-full text-white flex items-center justify-center text-sm font-bold flex-shrink-0 ${avatarColour(conv)}`}>
        {initialsOf(conv)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className={`truncate text-sm text-slate-900 ${unread ? 'font-bold' : 'font-semibold'}`}>{conversationTitle(conv)}</span>
          <span className={`text-xs flex-shrink-0 ${unread ? 'text-emerald-700 font-bold' : 'text-slate-400'}`}>{listTime(conv.last_message_at)}</span>
        </span>
        <span className="flex items-center justify-between gap-2 mt-0.5">
          <span className="text-[13px] text-slate-500 truncate flex items-center gap-1">
            {conv.last_message_direction === 'OUT' && <CheckCheck className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" aria-hidden />}
            <span className="truncate">{previewText(conv)}</span>
          </span>
          {unread && (
            <span className="bg-emerald-600 text-white text-[11px] font-bold min-w-5 h-5 px-1.5 rounded-full flex items-center justify-center flex-shrink-0">{conv.unread_count}</span>
          )}
        </span>
        <span className="flex items-center gap-1.5 mt-1.5">
          <span className="text-[11px] font-bold uppercase tracking-wide text-slate-400">{CONTACT_LABEL[conv.contact_type] || 'Unknown'}</span>
          {needs && <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${PILL.warn}`}>Needs reply</span>}
          {!open && <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${PILL.mute}`}>Window closed</span>}
        </span>
      </span>
    </button>
  );
};

const FilterChip = ({ on, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-pressed={on}
    className={`px-3 py-1 rounded-full text-[13px] font-semibold border ${on ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-100'}`}
  >
    {children}
  </button>
);

const WhatsAppInboxPage = () => {
  const { adminToken, hasPermission } = useAdminAuth();
  const canReply = hasPermission('WHATSAPP_REPLY');

  const [conversations, setConversations] = useState([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [searchText, setSearchText] = useState(''); // what's typed
  const [search, setSearch] = useState(''); // what's applied (Enter, or after a short pause)
  const [filter, setFilter] = useState('ALL');
  const [canLoadMore, setCanLoadMore] = useState(false);
  const [, setTick] = useState(0);

  const [selectedId, setSelectedId] = useState(null);
  const [extraConv, setExtraConv] = useState(null); // selected chat that isn't in the loaded list yet
  const [messages, setMessages] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [threadLoading, setThreadLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [openedUnread, setOpenedUnread] = useState(0); // unread count when the chat was opened (for the divider)
  const [panelOpen, setPanelOpen] = useState(true);

  const [templateData, setTemplateData] = useState({ configured: true, templates: null, loading: true });
  const [dialog, setDialog] = useState(null); // { conversationId } | { newChat: true }

  const selectedRef = useRef(null);
  const searchRef = useRef('');
  selectedRef.current = selectedId;
  searchRef.current = search;

  const selected = conversations.find((c) => c.conversation_id === selectedId) || (extraConv?.conversation_id === selectedId ? extraConv : null);

  // Window pills and the "Needs reply" / "Window closed" filters depend on the clock.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60000);
    return () => clearInterval(t);
  }, []);

  // The list is fetched with the search term only. The Unread / Needs reply / Window closed chips
  // filter the loaded page in the browser (the API has no such filters), so their counts cover the
  // conversations loaded so far; "Load more" brings in older ones.
  const loadList = useCallback(async () => {
    try {
      const res = await apiClient.getWaConversations({ search: searchRef.current.trim(), limit: PAGE });
      noteServerTime(res.conversations?.[0]?.server_now);
      setConversations(res.conversations || []);
      setCanLoadMore((res.conversations || []).length >= PAGE);
      setListError('');
    } catch (err) {
      setListError(err?.message || 'Failed to load conversations.');
    } finally {
      setListLoading(false);
    }
  }, []);

  const loadMoreList = async () => {
    const last = conversations[conversations.length - 1];
    if (!last) return;
    try {
      const res = await apiClient.getWaConversations({ search: search.trim(), limit: PAGE, before: last.last_message_at });
      setConversations((prev) => [...prev, ...(res.conversations || []).filter((c) => !prev.some((p) => p.conversation_id === c.conversation_id))]);
      setCanLoadMore((res.conversations || []).length >= PAGE);
    } catch (err) {
      setListError(err?.message || 'Failed to load more.');
    }
  };

  // Admin routes share one ApiClient; make sure it carries this admin's token.
  useEffect(() => {
    if (adminToken) apiClient.setToken(adminToken);
  }, [adminToken]);

  // Typing applies after a short pause; Enter applies at once.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchText), 400);
    return () => clearTimeout(t);
  }, [searchText]);

  // Initial load, then reload whenever the applied search changes.
  useEffect(() => {
    if (!adminToken) return;
    loadList();
  }, [adminToken, search, loadList]);

  // Templates: needed up-front to show readable text for automated template messages in history.
  const loadTemplates = useCallback(async (refresh = false) => {
    setTemplateData((d) => ({ ...d, loading: true }));
    try {
      const res = await apiClient.getWaTemplates(refresh);
      setTemplateData({ configured: res.configured, templates: res.templates, loading: false });
    } catch {
      setTemplateData((d) => ({ ...d, loading: false }));
    }
  }, []);
  useEffect(() => {
    if (adminToken) loadTemplates();
  }, [adminToken, loadTemplates]);

  const openConversation = useCallback(async (id, knownConv) => {
    setSelectedId(id);
    setExtraConv(knownConv || null);
    setMessages([]);
    setHasMore(false);
    setOpenedUnread(knownConv?.unread_count || 0); // captured before the count is reset below
    setThreadLoading(true);
    try {
      const [msgRes, conv] = await Promise.all([
        apiClient.getWaMessages(id),
        knownConv ? Promise.resolve(knownConv) : apiClient.getWaConversation(id),
      ]);
      if (selectedRef.current !== id) return; // admin already moved to another chat
      noteServerTime(conv.server_now);
      setMessages(msgRes.messages || []);
      setHasMore(!!msgRes.has_more);
      if (!knownConv) {
        setExtraConv(conv);
        setOpenedUnread(conv.unread_count || 0);
      }
      if ((conv.unread_count || 0) > 0) {
        apiClient.markWaConversationRead(id).catch(() => {});
        setConversations((prev) => prev.map((c) => (c.conversation_id === id ? { ...c, unread_count: 0 } : c)));
        setExtraConv((c) => (c?.conversation_id === id ? { ...c, unread_count: 0 } : c));
      }
    } catch (err) {
      setListError(err?.message || 'Failed to open the conversation.');
    } finally {
      if (selectedRef.current === id) setThreadLoading(false);
    }
  }, []);

  const loadOlder = async () => {
    if (!messages.length) return;
    setLoadingOlder(true);
    try {
      const res = await apiClient.getWaMessages(selectedId, messages[0].created_at);
      setMessages((prev) => mergeMessages(prev, res.messages || []));
      setHasMore(!!res.has_more);
    } finally {
      setLoadingOlder(false);
    }
  };

  // Live updates. Handlers read refs so the subscription is made once per login, not per render.
  useEffect(() => {
    if (!adminToken) return undefined;

    const onMessage = ({ conversation, message }) => {
      noteServerTime(conversation.server_now);
      const isOpen = selectedRef.current === conversation.conversation_id;
      if (isOpen) {
        setMessages((prev) => {
          // The server copy of a message we're still showing as "Sending…" replaces it.
          let rest = prev;
          if (message.direction === 'OUT') {
            const i = prev.findIndex((m) => m.local && m.status === 'sending' && (m.body || '') === (message.body || ''));
            if (i >= 0) rest = prev.filter((_, idx) => idx !== i);
          }
          return mergeMessages(rest, [message]);
        });
        if (message.direction === 'IN' && !document.hidden) {
          apiClient.markWaConversationRead(conversation.conversation_id).catch(() => {});
          conversation = { ...conversation, unread_count: 0 };
        }
        setExtraConv((c) => (c?.conversation_id === conversation.conversation_id ? conversation : c));
      }
      if (searchRef.current.trim()) loadList(); // a searched list can't be patched locally with confidence
      else setConversations((prev) => upsertConversation(prev, conversation));
    };
    const onStatus = ({ conversation_id: cid, message_id: mid, status, error_code: code, error_message: msg }) => {
      if (selectedRef.current !== cid) return;
      setMessages((prev) => prev.map((m) => (m.message_id === mid ? { ...m, status, error_code: code, error_message: msg } : m)));
    };
    const onRead = ({ conversation }) => setConversations((prev) => prev.map((c) => (c.conversation_id === conversation.conversation_id ? { ...c, unread_count: conversation.unread_count } : c)));

    const unsubscribe = subscribeWhatsApp(adminToken, { 'wa:message': onMessage, 'wa:status': onStatus, 'wa:read': onRead });
    // After a dropped connection, anything missed is re-synced.
    const offConnect = onWhatsAppConnect(adminToken, () => {
      loadList();
      const id = selectedRef.current;
      if (id) apiClient.getWaMessages(id).then((res) => setMessages((prev) => mergeMessages(prev, res.messages || []))).catch(() => {});
    });
    return () => { unsubscribe(); offConnect(); };
  }, [adminToken, loadList]);

  // Optimistic send: the message appears at once as "Sending…", is swapped for the server's copy
  // when the request succeeds (newest page refetched, merged by id) and is marked failed, keeping
  // its payload for Retry, when it doesn't. Never rejects, so the composer clears immediately.
  const handleSend = async ({ text, file }) => {
    const convId = selectedRef.current;
    if (!convId) return;
    const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const temp = {
      message_id: tempId,
      direction: 'OUT',
      msg_type: file ? mediaKind(file) : 'text',
      body: text || null,
      media_filename: file?.name || null,
      media_mime: file?.type || null,
      status: 'sending',
      created_at: new Date(serverNow()).toISOString(),
      sent_by_user_id: 'me',
      sent_by_name: 'You',
      local: true,
      payload: { text, file },
    };
    setMessages((prev) => mergeMessages(prev, [temp]));
    try {
      await apiClient.sendWaMessage(convId, { text, file });
      const res = await apiClient.getWaMessages(convId);
      if (selectedRef.current === convId) setMessages((prev) => mergeMessages(prev.filter((m) => m.message_id !== tempId), res.messages || []));
    } catch (err) {
      if (selectedRef.current === convId) {
        setMessages((prev) => prev.map((m) => (m.message_id === tempId ? { ...m, status: 'failed', error_message: err?.message || 'Failed to send.' } : m)));
      }
    }
  };

  // Retry re-sends the same payload as a new message and clears the failed one if it was ours.
  const handleRetry = (msg) => {
    const payload = msg.local ? msg.payload : { text: msg.body, file: null };
    if (msg.local) setMessages((prev) => prev.filter((m) => m.message_id !== msg.message_id));
    handleSend(payload);
  };

  const handleTemplateSent = async (conversationId) => {
    setDialog(null);
    await loadList();
    if (conversationId) await openConversation(conversationId);
  };

  const backToList = () => { setSelectedId(null); setExtraConv(null); };

  const applySearch = () => setSearch(searchText);
  const clearFilters = () => { setSearchText(''); setSearch(''); setFilter('ALL'); };

  const counts = Object.fromEntries(FILTERS.map(([k]) => [k, conversations.filter((c) => matchesFilter(c, k)).length]));
  const shown = conversations.filter((c) => matchesFilter(c, filter));
  const filtered = !!search.trim() || filter !== 'ALL';

  return (
    <AdminLayout
      fill
      title="WhatsApp Inbox"
      subtitle="Messages with clients and staff. Reply while the 24-hour window is open, or send an approved template."
      actions={canReply && (
        <button
          type="button"
          onClick={() => setDialog({ newChat: true })}
          className="inline-flex items-center gap-1.5 h-9 px-3.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
        >
          <Plus className="w-4 h-4" /> New chat
        </button>
      )}
    >
      <div className="flex-1 min-h-[480px] bg-white rounded-xl border border-slate-200 overflow-hidden flex">
        {/* Conversation list */}
        <div className={`${selectedId ? 'hidden md:flex' : 'flex'} flex-col w-full md:w-80 lg:w-[340px] border-r border-slate-200 flex-shrink-0 min-h-0`}>
          <div className="px-3.5 py-3 space-y-2.5 border-b border-slate-200">
            <div className="relative">
              <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" aria-hidden />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') applySearch(); }}
                aria-label="Search conversations"
                placeholder="Search name, number or message"
                className="w-full h-[38px] pl-9 pr-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-600 focus:ring-[3px] focus:ring-blue-100"
              />
            </div>
            <div className="flex gap-1.5 flex-wrap">
              {FILTERS.map(([key, label]) => (
                <FilterChip key={key} on={filter === key} onClick={() => setFilter(key)}>{label} · {counts[key]}</FilterChip>
              ))}
            </div>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto">
            {listError && <div role="alert" className="m-3 bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded-lg text-sm">{listError}</div>}
            {listLoading ? (
              <div className="py-16 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-blue-600" /></div>
            ) : shown.length === 0 ? (
              <div className="py-12 px-6 text-center text-sm text-slate-500">
                <MessageCircle className="w-8 h-8 mx-auto mb-2 text-slate-300" />
                {filtered ? 'No conversations match.' : 'No WhatsApp messages yet. They appear here as soon as one is sent or received.'}
                {filtered && (
                  <div className="mt-2.5">
                    <button type="button" onClick={clearFilters} className="h-[30px] px-2.5 text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100">Clear filters</button>
                  </div>
                )}
                {filtered && canLoadMore && (
                  <div className="mt-2"><button type="button" onClick={loadMoreList} className="text-xs font-semibold text-blue-700 hover:underline">Search older conversations</button></div>
                )}
              </div>
            ) : (
              <>
                {shown.map((c) => (
                  <ConversationRow key={c.conversation_id} conv={c} active={c.conversation_id === selectedId} onClick={() => openConversation(c.conversation_id, c)} />
                ))}
                {canLoadMore && (
                  <button type="button" onClick={loadMoreList} className="w-full py-3 text-xs font-semibold text-blue-700 hover:bg-blue-50">Load more</button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Thread */}
        <div className={`${selectedId ? 'flex' : 'hidden md:flex'} flex-col flex-1 min-w-0 min-h-0`}>
          {selected ? (
            <ChatThread
              key={selected.conversation_id}
              conversation={selected}
              messages={messages}
              hasMore={hasMore}
              loading={threadLoading}
              loadingOlder={loadingOlder}
              templates={templateData.templates}
              canReply={canReply}
              initialUnread={openedUnread}
              panelOpen={panelOpen}
              onTogglePanel={() => setPanelOpen((v) => !v)}
              onLoadOlder={loadOlder}
              onSend={handleSend}
              onRetry={handleRetry}
              onOpenTemplate={() => setDialog({ conversationId: selected.conversation_id })}
              onBack={backToList}
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center p-6">
              <div className="w-14 h-14 rounded-full bg-slate-100 flex items-center justify-center mb-3"><MessageCircle className="w-7 h-7 text-slate-300" /></div>
              <p className="text-base font-semibold text-slate-700">Select a conversation</p>
              <p className="text-[13px] text-slate-500 mt-1 max-w-[300px]">Pick a chat on the left to read the history and reply.</p>
              {canReply && (
                <button type="button" onClick={() => setDialog({ newChat: true })} className="mt-4 inline-flex items-center gap-1.5 h-9 px-3.5 text-sm font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-lg">
                  <LayoutTemplate className="w-4 h-4" /> Start a chat with a template
                </button>
              )}
            </div>
          )}
        </div>

        {/* Contact panel: desktop only, collapsible */}
        {selected && panelOpen && (
          <div className="hidden lg:flex min-h-0">
            <ContactPanel key={selected.conversation_id} conversation={selected} />
          </div>
        )}
      </div>

      {dialog && (
        <TemplateDialog
          mode={dialog}
          templates={templateData.templates}
          configured={templateData.configured}
          loading={templateData.loading}
          contact={dialog.conversationId && selected?.conversation_id === dialog.conversationId ? selected : null}
          onReload={() => loadTemplates(true)}
          onClose={() => setDialog(null)}
          onSent={handleTemplateSent}
        />
      )}
    </AdminLayout>
  );
};

export default WhatsAppInboxPage;
