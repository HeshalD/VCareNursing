import React, { useEffect, useMemo, useState } from 'react';
import { X, Search, Loader2, Send, RefreshCw, ArrowLeft, Paperclip, AlertTriangle } from 'lucide-react';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import { PILL, fillTemplate, normalisePhone, shortName } from './waUtils';

const MEDIA_ACCEPT = {
  IMAGE: 'image/jpeg,image/png',
  VIDEO: 'video/mp4,video/3gpp',
  DOCUMENT: 'application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt',
};

const CATEGORIES = [['ALL', 'All'], ['UTILITY', 'Utility'], ['MARKETING', 'Marketing']];
const titleCase = (s) => (s ? s[0] + s.slice(1).toLowerCase() : '');

const Field = ({ label, children, hint, htmlFor }) => (
  <div>
    <label htmlFor={htmlFor} className="block text-xs font-semibold text-slate-600 mb-1">{label}</label>
    {children}
    {hint && <p className="text-xs text-slate-500 mt-1">{hint}</p>}
  </div>
);

const inputCls = 'w-full h-[38px] px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-600 focus:ring-[3px] focus:ring-blue-100';

// WhatsApp-style bubble. Unfilled {{n}} placeholders are highlighted amber.
const Preview = ({ def, bodyParams, headerParams, file }) => {
  const parts = fillTemplate(def.body.text, bodyParams).split(/(\{\{\d+\}\})/g).filter((p) => p !== '');
  // Image header preview: read the chosen file asynchronously (no object URL to leak or revoke).
  const [img, setImg] = useState({ file: null, url: null });
  useEffect(() => {
    if (!file || !file.type?.startsWith('image/')) return undefined;
    let live = true;
    const reader = new FileReader();
    reader.onload = () => { if (live) setImg({ file, url: reader.result }); };
    reader.readAsDataURL(file);
    return () => { live = false; };
  }, [file]);
  const imgUrl = img.file === file ? img.url : null;

  const header = def.header;
  return (
    <div className="bg-slate-100 rounded-xl p-4">
      <div className="bg-emerald-100 rounded-[14px] rounded-br-sm px-3 py-2.5 max-w-[340px] ml-auto">
        {header?.format === 'TEXT' && header.text && (
          <p className="text-sm font-bold text-slate-900 mb-1">{fillTemplate(header.text, headerParams)}</p>
        )}
        {header && header.format !== 'TEXT' && (
          imgUrl ? (
            <img src={imgUrl} alt="" className="h-[120px] w-full rounded-lg object-cover mb-1.5" />
          ) : (
            <div className="h-[120px] rounded-lg bg-emerald-200 flex items-center justify-center text-xs font-semibold text-emerald-900 mb-1.5 px-2 text-center">
              {file ? file.name : `Header ${header.format.toLowerCase()}`}
            </div>
          )
        )}
        <p className="text-sm leading-[1.45] text-slate-900 whitespace-pre-wrap break-words">
          {parts.map((p, i) => (/^\{\{\d+\}\}$/.test(p)
            ? <span key={i} className="px-1 rounded bg-amber-200 text-amber-900">{p}</span>
            : <React.Fragment key={i}>{p}</React.Fragment>))}
        </p>
        {def.footer && <p className="text-xs text-slate-500 mt-1">{def.footer}</p>}
        {def.buttons.length > 0 && (
          <div className="mt-2 border-t border-emerald-200 pt-1.5 space-y-1">
            {def.buttons.map((b, i) => (
              <p key={i} className="text-center text-[13px] font-semibold text-sky-700">{b.text}</p>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

// Greeting variable ("Hello {{1}},") is filled with the contact's short name when we know who it is.
// Meta templates carry no variable meaning, so this only fires when {{1}} directly follows a greeting.
const prefillBody = (def, contact) => {
  const params = Array(def.body.variableCount).fill('');
  const name = shortName(contact?.display_name);
  if (name && params.length && /^\s*(hi|hello|dear|hey|good\s+\w+)[,\s]+\{\{\s*1\s*\}\}/i.test(def.body.text)) params[0] = name;
  return params;
};

// mode: { conversationId } to message an existing chat, or { newChat: true } to start one by phone number.
// contact (optional): the open conversation, used to pre-fill the client's name.
const TemplateDialog = ({ mode, templates, configured, loading, contact, onReload, onClose, onSent }) => {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('ALL');
  const [selected, setSelected] = useState(null);
  const [phone, setPhone] = useState('');
  const [bodyParams, setBodyParams] = useState([]);
  const [headerParams, setHeaderParams] = useState([]);
  const [buttonParams, setButtonParams] = useState([]);
  const [file, setFile] = useState(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !sending) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, sending]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (templates || []).filter((t) => (category === 'ALL' || t.category === category)
      && (!q || t.name.toLowerCase().includes(q) || t.body.text.toLowerCase().includes(q)));
  }, [templates, query, category]);

  const pick = (def) => {
    setSelected(def);
    setBodyParams(prefillBody(def, contact));
    setHeaderParams(Array(def.header?.variableCount || 0).fill(''));
    setButtonParams(Array(def.buttons.filter((b) => b.urlVariableCount).length).fill(''));
    setFile(null);
    setError('');
  };

  const setAt = (setter) => (i, v) => setter((arr) => arr.map((x, idx) => (idx === i ? v : x)));

  // New chat: live validation; Sri Lankan 0XX numbers become +94, anything else needs its + code.
  const e164 = mode.newChat ? normalisePhone(phone) : null;
  const phoneHint = !mode.newChat ? null
    : e164 ? { ok: true, text: `Will be sent to ${formatMobileNumber(e164)}` }
      : phone.trim() ? { ok: false, text: 'Enter a valid number, e.g. 077 123 4567, or include the + country code.' }
        : { ok: null, text: 'Sri Lankan numbers can be typed as 077 123 4567. Other countries need the + code.' };

  const needsFile = selected?.header && selected.header.format !== 'TEXT';
  const complete = !!selected
    && bodyParams.every((p) => p.trim())
    && headerParams.every((p) => p.trim())
    && buttonParams.every((p) => p.trim())
    && (!needsFile || file)
    && (mode.newChat ? !!e164 : !!mode.conversationId);

  const send = async () => {
    setSending(true);
    setError('');
    try {
      const res = await apiClient.sendWaTemplate({
        conversationId: mode.conversationId,
        phone: mode.newChat ? e164 : undefined,
        name: selected.name,
        language: selected.language,
        bodyParams,
        headerParams,
        buttonParams,
        file,
      });
      onSent(res.conversation_id);
    } catch (err) {
      setError(err?.message || 'Failed to send the template.');
    } finally {
      setSending(false);
    }
  };

  let urlButtonIdx = -1;
  const hasFields = (selected?.header?.format === 'TEXT' && headerParams.length > 0) || bodyParams.length > 0 || buttonParams.length > 0 || needsFile;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto" role="dialog" aria-modal="true" aria-label={mode.newChat ? 'Start a new chat' : 'Send a template message'}>
      <div className="absolute inset-0 bg-slate-900/45" onClick={sending ? undefined : onClose} />
      <div className="relative bg-white w-full max-w-[880px] max-h-[92vh] rounded-xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-[22px] py-4 border-b border-slate-200 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2 min-w-0">
            {selected && (
              <button type="button" onClick={() => setSelected(null)} className="w-9 h-9 -mt-1 inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Back to templates">
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900 truncate">{mode.newChat ? 'Start a new chat' : 'Send a template message'}</h2>
              <p className="text-[13px] text-slate-500 mt-0.5">Approved templates can be sent at any time, even after the 24-hour window.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="w-9 h-9 inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-[22px] py-[18px] space-y-4">
          {error && <div role="alert" className="bg-red-50 border border-red-200 text-red-700 px-3 py-2.5 rounded-[10px] text-[13px]">{error}</div>}

          {mode.newChat && (
            <Field label="Phone number" htmlFor="wa-new-phone">
              <input id="wa-new-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="077 123 4567" className={inputCls} aria-describedby="wa-new-phone-hint" />
              <p id="wa-new-phone-hint" className={`text-xs mt-1 ${phoneHint.ok === true ? 'text-emerald-700 font-medium' : phoneHint.ok === false ? 'text-red-700' : 'text-slate-500'}`}>{phoneHint.text}</p>
            </Field>
          )}

          {!selected ? (
            <>
              <div className="flex gap-2.5 items-center flex-wrap">
                <div className="relative flex-1 min-w-[220px]">
                  <Search className="absolute left-3 top-[11px] w-4 h-4 text-slate-400" aria-hidden />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label="Search templates"
                    placeholder="Search templates"
                    className={`${inputCls} pl-9`}
                  />
                </div>
                <div className="flex gap-1.5">
                  {CATEGORIES.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setCategory(key)}
                      aria-pressed={category === key}
                      className={`px-3 py-1 rounded-full text-[13px] font-semibold border ${category === key ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-100'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button type="button" onClick={onReload} disabled={loading} className="inline-flex items-center gap-1.5 h-9 px-3.5 text-sm font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed">
                  <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Reload
                </button>
              </div>

              {loading && !templates ? (
                <div className="py-10 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-blue-600" /></div>
              ) : !configured ? (
                <div className="rounded-[10px] bg-amber-50 border border-amber-200 text-amber-800 text-sm p-4 flex gap-2">
                  <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                  <span>Templates can't be loaded yet. Add <code className="font-mono text-xs">META_WA_WABA_ID</code> (your WhatsApp Business Account ID) to the server settings.</span>
                </div>
              ) : filtered.length === 0 ? (
                <p className="py-6 text-center text-[13px] text-slate-500">No approved templates match.</p>
              ) : (
                <ul className="space-y-2.5">
                  {filtered.map((t) => (
                    <li key={`${t.name}:${t.language}`}>
                      <button
                        type="button"
                        disabled={!t.supported}
                        onClick={() => pick(t)}
                        className="w-full text-left rounded-xl border border-slate-200 bg-white px-3.5 py-3 hover:border-blue-400 hover:bg-blue-50/40 disabled:opacity-60 disabled:hover:border-slate-200 disabled:hover:bg-white disabled:cursor-not-allowed"
                      >
                        <span className="flex items-center gap-2 flex-wrap">
                          <b className="text-sm text-slate-900">{t.name}</b>
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${PILL.mute}`}>{titleCase(t.category)}</span>
                          <span className="text-xs text-slate-400">{t.language}</span>
                        </span>
                        <span className="block text-[13px] text-slate-500 mt-1 leading-[1.45] line-clamp-2 whitespace-pre-wrap">{t.body.text}</span>
                        {!t.supported && <span className="block text-xs text-amber-700 mt-1">{t.unsupportedReason}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div className="flex gap-[22px] flex-wrap items-start">
              <div className="flex-1 basis-[340px] min-w-0 space-y-3">
                {selected.header?.format === 'TEXT' && headerParams.map((v, i) => (
                  <Field key={`h${i}`} label={`Header variable {{${i + 1}}}`} htmlFor={`wa-h${i}`}>
                    <input id={`wa-h${i}`} type="text" value={v} onChange={(e) => setAt(setHeaderParams)(i, e.target.value)} className={inputCls} />
                  </Field>
                ))}
                {needsFile && (
                  <div>
                    <p className="block text-xs font-semibold text-slate-600 mb-1">Header {selected.header.format.toLowerCase()}</p>
                    <label className="inline-flex items-center gap-2 h-9 px-3.5 text-sm font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer hover:bg-slate-100 max-w-full">
                      <Paperclip className="w-4 h-4 flex-shrink-0" />
                      <span className="truncate">{file ? file.name : 'Choose a file'}</span>
                      <input type="file" accept={MEDIA_ACCEPT[selected.header.format]} className="hidden" onChange={(e) => setFile(e.target.files?.[0] || null)} />
                    </label>
                    {file && (
                      <button type="button" onClick={() => setFile(null)} className="ml-2 text-[13px] font-semibold text-blue-700 hover:underline">Remove</button>
                    )}
                    <p className="text-xs text-slate-500 mt-1">This template needs {selected.header.format === 'IMAGE' ? 'an image (JPG or PNG)' : `a ${selected.header.format.toLowerCase()}`} in its header.</p>
                  </div>
                )}
                {bodyParams.map((v, i) => (
                  <Field key={`b${i}`} label={`Message variable {{${i + 1}}}`} htmlFor={`wa-b${i}`}>
                    <input id={`wa-b${i}`} type="text" value={v} onChange={(e) => setAt(setBodyParams)(i, e.target.value)} className={inputCls} />
                  </Field>
                ))}
                {selected.buttons.map((b, i) => {
                  if (!b.urlVariableCount) return null;
                  urlButtonIdx += 1;
                  const idx = urlButtonIdx;
                  return (
                    <Field key={`btn${i}`} label={`"${b.text}" button link`} htmlFor={`wa-btn${idx}`} hint={`Added to the end of ${b.url.replace(/\{\{\d+\}\}/, '')}`}>
                      <input id={`wa-btn${idx}`} type="text" value={buttonParams[idx]} onChange={(e) => setAt(setButtonParams)(idx, e.target.value)} className={inputCls} />
                    </Field>
                  );
                })}
                {!hasFields && <p className="text-[13px] text-slate-500">This template has no variables. It is ready to send.</p>}
              </div>
              <div className="flex-1 basis-[320px] min-w-0 md:sticky md:top-0">
                <p className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Preview</p>
                <Preview def={selected} bodyParams={bodyParams} headerParams={headerParams} file={file} />
              </div>
            </div>
          )}
        </div>

        {selected && (
          <div className="px-[22px] py-3.5 border-t border-slate-200 flex items-center justify-end gap-2.5">
            <button type="button" onClick={onClose} className="h-9 px-3.5 text-sm font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100">Cancel</button>
            <button
              type="button"
              disabled={!complete || sending}
              onClick={send}
              className="inline-flex items-center gap-1.5 h-9 px-3.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Send template
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default TemplateDialog;
