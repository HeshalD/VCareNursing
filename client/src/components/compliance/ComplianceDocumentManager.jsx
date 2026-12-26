import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle, ArrowDown, ArrowUp, BadgeCheck, Check, Eye, FileText, GripVertical,
  History, Loader2, Lock, Plus, Trash2, X, XCircle,
} from 'lucide-react';
import apiClient from '../../api/api';
import CameraCaptureButton from '../common/CameraCaptureButton';
import { prepareImageFiles } from '../../utils/cameraImage';
import {
  COMPLIANCE_ACCEPT, COMPLIANCE_MAX_PAGES, COMPLIANCE_STATUS_STYLES, checkComplianceFiles, isImageUrl,
} from '../../utils/complianceDocs';

// Multi-page Grama Niladhari / Police report manager, shared by the public upload
// page (applicant / staff, translated) and the admin panel (English).
//
// props:
//   scope       api scope, see apiClient.complianceBasePath
//   mode        'public' | 'admin'
//   canEdit     may add / delete / reorder pages (public: always; admin: STAFF_DOC_ADMIN_UPLOAD)
//   canVerify   admin may verify / reject (STAFF_DOC_VERIFY)
//   onChange    called with the documents array after every load / change
//   readOnly    show pages only, no actions at all
//   authToken   admin token to set on the api client before each call (admin pages)

const STATUS_KEYS = {
  NOT_SUBMITTED: 'status.notSubmitted',
  AWAITING_REVIEW: 'status.awaitingReview',
  VERIFIED: 'status.verified',
  REJECTED: 'status.rejected',
};

const DOC_TEXT_KEYS = {
  GRAMA_NILADHARI: 'gramaNiladhari',
  POLICE_REPORT: 'policeReport',
};

const formatDateTime = (v) => {
  if (!v) return '';
  const d = new Date(v);
  return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const StatusBadge = ({ status, label }) => {
  const s = COMPLIANCE_STATUS_STYLES[status] || COMPLIANCE_STATUS_STYLES.NOT_SUBMITTED;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full border ${s.text} ${s.bg} ${s.border}`}>
      {status === 'VERIFIED' && <BadgeCheck className="w-3 h-3" />}
      {status === 'REJECTED' && <XCircle className="w-3 h-3" />}
      {label}
    </span>
  );
};

const PageThumb = ({ page }) => (
  isImageUrl(page.file_url, page.mime_type)
    ? <img src={page.file_url} alt="" className="w-10 h-10 rounded-md object-cover border border-slate-200 flex-shrink-0 bg-slate-50" />
    : (
      <div className="w-10 h-10 rounded-md border border-slate-200 bg-slate-50 flex items-center justify-center flex-shrink-0">
        <FileText className="w-5 h-5 text-slate-400" />
      </div>
    )
);

const DocumentCard = ({ doc, mode, canEdit, canVerify, readOnly, busy, onAdd, onDelete, onReorder, onVerify, onReject }) => {
  const { t } = useTranslation('staffDocumentUpload');
  const isAdmin = mode === 'admin';
  const inputRef = useRef(null);
  const [localError, setLocalError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [dragIndex, setDragIndex] = useState(null);
  const [overIndex, setOverIndex] = useState(null);

  const docKey = DOC_TEXT_KEYS[doc.doc_type];
  const title = isAdmin ? doc.label : t(`documents.${docKey}.title`);
  const statusLabel = isAdmin
    ? COMPLIANCE_STATUS_STYLES[doc.status]?.label
    : t(STATUS_KEYS[doc.status] || STATUS_KEYS.NOT_SUBMITTED);
  const locked = !isAdmin && doc.status === 'VERIFIED';
  const editable = canEdit && !readOnly && !locked;
  const pageCount = doc.pages.length;
  const full = pageCount >= COMPLIANCE_MAX_PAGES;

  const msg = (publicKey, adminText, vars) => (isAdmin ? adminText : t(publicKey, vars));

  // Large phone photos are shrunk first, so a camera shot doesn't trip the 10 MB limit.
  const processFiles = async (picked, fromCamera = false) => {
    if (!picked.length) return;
    const files = await prepareImageFiles(picked, { fromCamera });
    const problem = checkComplianceFiles(files, pageCount);
    if (problem === 'type') return setLocalError(msg('errors.fileTypeError', 'Only JPG, PNG or PDF files are accepted.'));
    if (problem === 'size') return setLocalError(msg('errors.fileTooLarge', 'Each file must be 10 MB or smaller.'));
    if (problem === 'count') {
      return setLocalError(msg('errors.tooManyPages', `At most ${COMPLIANCE_MAX_PAGES} pages per document. ${COMPLIANCE_MAX_PAGES - pageCount} more can be added.`,
        { max: COMPLIANCE_MAX_PAGES, left: COMPLIANCE_MAX_PAGES - pageCount }));
    }
    setLocalError('');
    onAdd(doc.doc_type, files);
  };

  const handleFiles = (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    processFiles(files);
  };

  const move = (from, to) => {
    if (to < 0 || to >= pageCount || from === to) return;
    const ids = doc.pages.map((p) => p.page_id);
    const [m] = ids.splice(from, 1);
    ids.splice(to, 0, m);
    onReorder(doc.doc_type, ids);
  };

  const cardTone = doc.status === 'VERIFIED' ? 'border-emerald-200'
    : doc.status === 'REJECTED' ? 'border-red-200'
      : 'border-slate-200';

  return (
    <div className={`rounded-xl border-2 bg-white p-4 sm:p-5 ${cardTone}`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
            <StatusBadge status={doc.status} label={statusLabel} />
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            {isAdmin
              ? `${pageCount} of ${COMPLIANCE_MAX_PAGES} pages`
              : t('docCard.pageCount', { count: pageCount, max: COMPLIANCE_MAX_PAGES })}
            {isAdmin && doc.reviewed_at && (doc.status === 'VERIFIED' || doc.status === 'REJECTED') && (
              <> · {doc.status === 'VERIFIED' ? 'Verified' : 'Rejected'} by {doc.reviewed_by_name || 'Admin'} on {formatDateTime(doc.reviewed_at)}</>
            )}
          </p>
          {!isAdmin && (
            <p className="text-xs text-slate-400 mt-1">{t(`documents.${docKey}.description`)}</p>
          )}
        </div>
        {busy && <Loader2 className="w-4 h-4 animate-spin text-indigo-500 flex-shrink-0" />}
      </div>

      {doc.status === 'REJECTED' && doc.rejection_reason && (
        <div className="mt-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700 flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
          <span>
            {isAdmin ? <><span className="font-semibold">Reason:</span> {doc.rejection_reason}</> : t('docCard.rejectedReason', { reason: doc.rejection_reason })}
          </span>
        </div>
      )}

      {locked && (
        <div className="mt-3 rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-700 flex items-start gap-2">
          <Lock className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
          <span>{t('docCard.lockedNote')}</span>
        </div>
      )}

      {/* Pages */}
      {pageCount > 0 && (
        <ol className="mt-3 space-y-2">
          {doc.pages.map((page, i) => (
            <li
              key={page.page_id}
              draggable={editable && pageCount > 1 && !busy}
              onDragStart={(e) => { setDragIndex(i); e.dataTransfer.effectAllowed = 'move'; }}
              onDragOver={(e) => { if (dragIndex !== null) { e.preventDefault(); setOverIndex(i); } }}
              onDragLeave={() => setOverIndex((o) => (o === i ? null : o))}
              onDrop={(e) => { e.preventDefault(); if (dragIndex !== null) move(dragIndex, i); setDragIndex(null); setOverIndex(null); }}
              onDragEnd={() => { setDragIndex(null); setOverIndex(null); }}
              className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-2 bg-white transition-colors ${
                overIndex === i && dragIndex !== null && dragIndex !== i ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200'
              } ${dragIndex === i ? 'opacity-50' : ''}`}
            >
              {editable && pageCount > 1 && (
                <GripVertical className="w-4 h-4 text-slate-300 cursor-grab flex-shrink-0 hidden sm:block" />
              )}
              <PageThumb page={page} />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-slate-700">
                  {isAdmin ? `Page ${i + 1}` : t('docCard.page', { n: i + 1 })}
                </p>
                <p className="text-[11px] text-slate-400 truncate">
                  {page.file_name || ''}
                  {isAdmin && page.uploaded_by_name && <> · {page.uploaded_by_kind === 'LEGACY' ? 'earlier single-file upload' : `by ${page.uploaded_by_name}`} · {formatDateTime(page.uploaded_at)}</>}
                </p>
              </div>
              <a
                href={page.file_url}
                target="_blank"
                rel="noopener noreferrer"
                className="p-1.5 rounded text-blue-600 hover:bg-blue-50"
                title={isAdmin ? 'View' : t('docCard.view')}
              >
                <Eye className="w-4 h-4" />
              </a>
              {editable && pageCount > 1 && (
                <div className="flex flex-col">
                  <button type="button" disabled={busy || i === 0} onClick={() => move(i, i - 1)}
                    className="p-0.5 rounded text-slate-400 hover:text-slate-700 disabled:opacity-30"
                    title={isAdmin ? 'Move up' : t('docCard.moveUp')}>
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button type="button" disabled={busy || i === pageCount - 1} onClick={() => move(i, i + 1)}
                    className="p-0.5 rounded text-slate-400 hover:text-slate-700 disabled:opacity-30"
                    title={isAdmin ? 'Move down' : t('docCard.moveDown')}>
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              {editable && (
                confirmDeleteId === page.page_id ? (
                  <div className="flex items-center gap-1">
                    <button type="button" disabled={busy} onClick={() => { setConfirmDeleteId(null); onDelete(page.page_id); }}
                      className="px-2 py-1 rounded bg-red-600 text-white text-[11px] font-semibold hover:bg-red-500 disabled:opacity-60">
                      {isAdmin ? 'Remove' : t('docCard.confirmRemove')}
                    </button>
                    <button type="button" onClick={() => setConfirmDeleteId(null)}
                      className="p-1 rounded text-slate-400 hover:text-slate-700">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <button type="button" disabled={busy} onClick={() => setConfirmDeleteId(page.page_id)}
                    className="p-1.5 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-40"
                    title={isAdmin ? 'Remove page' : t('docCard.remove')}>
                    <Trash2 className="w-4 h-4" />
                  </button>
                )
              )}
            </li>
          ))}
        </ol>
      )}

      {editable && pageCount > 1 && (
        <p className="text-[11px] text-slate-400 mt-1.5">
          {isAdmin ? 'Drag pages or use the arrows to change the order.' : t('docCard.reorderHint')}
        </p>
      )}

      {localError && (
        <p className="text-xs text-red-600 mt-2 flex items-center gap-1">
          <AlertCircle className="w-3 h-3 flex-shrink-0" /> {localError}
        </p>
      )}

      {/* Actions */}
      {!readOnly && (
        <div className="flex items-center gap-2 mt-3 flex-wrap">
          {editable && !full && (
            <>
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                disabled={busy}
                className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-all disabled:opacity-60 ${
                  pageCount === 0
                    ? 'bg-indigo-600 text-white hover:bg-indigo-500 shadow-sm'
                    : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                {pageCount === 0
                  ? (isAdmin ? 'Upload pages' : t('docCard.upload'))
                  : (isAdmin ? 'Add more pages' : t('docCard.addMore'))}
              </button>
              <input ref={inputRef} type="file" multiple accept={COMPLIANCE_ACCEPT} onChange={handleFiles} className="hidden" />
              <CameraCaptureButton
                onFiles={(files) => processFiles(files, true)}
                disabled={busy}
                label={isAdmin ? 'Take photo' : t('docCard.takePhoto')}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 transition-all disabled:opacity-60"
              />
            </>
          )}
          {editable && full && (
            <span className="text-xs text-slate-400">
              {isAdmin ? `Maximum of ${COMPLIANCE_MAX_PAGES} pages reached.` : t('docCard.maxReached', { max: COMPLIANCE_MAX_PAGES })}
            </span>
          )}

          {isAdmin && canVerify && pageCount > 0 && !rejecting && (
            <div className="flex items-center gap-2 ml-auto">
              {doc.status !== 'VERIFIED' && (
                <button type="button" disabled={busy} onClick={() => onVerify(doc.doc_type)}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-500 disabled:opacity-60">
                  <Check className="w-3.5 h-3.5" /> Verify
                </button>
              )}
              {doc.status !== 'REJECTED' && (
                <button type="button" disabled={busy} onClick={() => { setRejecting(true); setReason(''); }}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-200 text-red-600 text-xs font-semibold hover:bg-red-50 disabled:opacity-60">
                  <XCircle className="w-3.5 h-3.5" /> Reject
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {isAdmin && rejecting && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50/50 p-3">
          <label className="block text-xs font-semibold text-slate-700 mb-1">Reason for rejecting (shown to the staff member)</label>
          <textarea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. The back side of the report is missing / the photo is blurry"
            className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm outline-none focus:border-red-300 focus:ring-2 focus:ring-red-100 bg-white"
          />
          <div className="flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setRejecting(false)}
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-600 hover:bg-slate-50">
              Cancel
            </button>
            <button type="button" disabled={busy || !reason.trim()}
              onClick={async () => { const ok = await onReject(doc.doc_type, reason.trim()); if (ok) setRejecting(false); }}
              className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-500 disabled:opacity-60">
              Reject document
            </button>
          </div>
        </div>
      )}

      {isAdmin && doc.deleted_pages?.length > 0 && (
        <div className="mt-3">
          <button type="button" onClick={() => setShowHistory((v) => !v)}
            className="flex items-center gap-1 text-[11px] font-medium text-slate-400 hover:text-slate-600">
            <History className="w-3 h-3" /> {showHistory ? 'Hide' : 'Show'} removed pages ({doc.deleted_pages.length})
          </button>
          {showHistory && (
            <ul className="mt-2 space-y-1.5">
              {doc.deleted_pages.map((p) => (
                <li key={p.page_id} className="flex items-center gap-2 text-[11px] text-slate-400">
                  <a href={p.file_url} target="_blank" rel="noopener noreferrer" className="text-blue-500 hover:underline truncate max-w-[50%]">
                    {p.file_name || 'file'}
                  </a>
                  <span className="truncate">removed by {p.deleted_by_name || p.deleted_by_kind} · {formatDateTime(p.deleted_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};

const ComplianceDocumentManager = ({ scope, mode = 'admin', authToken, canEdit = true, canVerify = false, readOnly = false, onChange, onLoaded }) => {
  const { t } = useTranslation('staffDocumentUpload');
  const isAdmin = mode === 'admin';
  const [docs, setDocs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState({});
  const scopeKey = JSON.stringify(scope);
  // Kept in refs so a parent re-render with new callbacks doesn't trigger a reload.
  const onChangeRef = useRef(onChange);
  const onLoadedRef = useRef(onLoaded);
  onChangeRef.current = onChange;
  onLoadedRef.current = onLoaded;

  const apply = useCallback((res) => {
    const documents = res?.data?.documents || [];
    setDocs(documents);
    onChangeRef.current?.(documents);
    return res;
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      if (authToken) apiClient.setToken(authToken);
      const res = await apiClient.getComplianceDocs(scope);
      apply(res);
      onLoadedRef.current?.(res.data);
    } catch (err) {
      setLoadError(err.message || (isAdmin ? 'Could not load documents.' : t('errors.invalidLink')));
      onLoadedRef.current?.(null, err);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, apply]);

  useEffect(() => { load(); }, [load]);

  const run = async (docType, fn) => {
    setBusy((b) => ({ ...b, [docType]: true }));
    setActionError('');
    setNotice('');
    try {
      if (authToken) apiClient.setToken(authToken);
      const res = await fn();
      apply(res);
      return res;
    } catch (err) {
      setActionError(err.message || (isAdmin ? 'Something went wrong.' : t('errors.uploadFailed')));
      // The server state may have moved on (e.g. verified meanwhile): reload it.
      if (err.code === 'DOCUMENT_LOCKED' || err.code === 'STALE_PAGE_LIST') load();
      return null;
    } finally {
      setBusy((b) => ({ ...b, [docType]: false }));
    }
  };

  const docTypeOfPage = (pageId) => docs.find((d) => d.pages.some((p) => p.page_id === pageId))?.doc_type;

  const handleReorder = (docType, ids) => {
    // Optimistic: show the new order straight away.
    setDocs((prev) => prev.map((d) => (d.doc_type !== docType ? d : {
      ...d, pages: ids.map((id) => d.pages.find((p) => p.page_id === id)).filter(Boolean),
    })));
    run(docType, () => apiClient.reorderCompliancePages(scope, docType, ids));
  };

  const handleReject = async (docType, reason) => {
    const res = await run(docType, () => apiClient.rejectComplianceDoc(scope, docType, reason));
    if (res) {
      setNotice(res.whatsapp === 'sent'
        ? 'Rejected. The staff member was notified on WhatsApp.'
        : 'Rejected. The reason is shown on their upload page (WhatsApp notice is not switched on yet).');
    }
    return !!res;
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="w-5 h-5 animate-spin text-indigo-500" />
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700 flex items-center gap-2">
        <AlertCircle className="w-4 h-4 flex-shrink-0" /> {loadError}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {actionError && (
        <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 flex-shrink-0" /> {actionError}
        </div>
      )}
      {notice && (
        <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600">{notice}</div>
      )}
      {!readOnly && !isAdmin && (
        <p className="text-xs text-slate-500">{t('docCard.multiHint', { max: COMPLIANCE_MAX_PAGES })}</p>
      )}
      {docs.map((doc) => (
        <DocumentCard
          key={doc.doc_type}
          doc={doc}
          mode={mode}
          canEdit={canEdit}
          canVerify={canVerify}
          readOnly={readOnly}
          busy={!!busy[doc.doc_type]}
          onAdd={(docType, files) => run(docType, () => apiClient.addCompliancePages(scope, docType, files))}
          onDelete={(pageId) => {
            const docType = docTypeOfPage(pageId);
            run(docType, () => apiClient.deleteCompliancePage(scope, pageId));
          }}
          onReorder={handleReorder}
          onVerify={(docType) => run(docType, () => apiClient.verifyComplianceDoc(scope, docType))}
          onReject={handleReject}
        />
      ))}
    </div>
  );
};

export default ComplianceDocumentManager;
