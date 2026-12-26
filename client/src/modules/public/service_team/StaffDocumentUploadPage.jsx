import React, { useCallback, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertCircle, BadgeCheck, CheckCircle2, ShieldCheck } from 'lucide-react';
import ComplianceDocumentManager from '../../../components/compliance/ComplianceDocumentManager';
import OnboardingBankCard from '../../../components/compliance/OnboardingBankCard';
// import LanguageToggle from '../../../i18n/LanguageToggle'; // hidden for this release

// Public upload page for the Grama Niladhari / Police reports (multi-page) and bank details.
//   /staff/documents/:token            staff member, link sent on WhatsApp (doc_upload_token)
//   /apply/documents/:applicationId    applicant, straight after OTP verification
const StaffDocumentUploadPage = () => {
  const { t } = useTranslation('staffDocumentUpload');
  const { token, applicationId } = useParams();
  const isApplicant = !!applicationId;

  const scope = useMemo(
    () => (isApplicant ? { mode: 'applicant', applicationId } : { mode: 'staff', token }),
    [isApplicant, applicationId, token]
  );

  const [ownerName, setOwnerName] = useState('');
  const [loadError, setLoadError] = useState('');
  const [docs, setDocs] = useState([]);
  const [bank, setBank] = useState(null);
  const [loaded, setLoaded] = useState(false);

  const handleLoaded = useCallback((data, err) => {
    if (err) { setLoadError(err.message || t('errors.invalidLink')); return; }
    setOwnerName(data?.owner?.name || '');
    setBank(data?.bank || null);
    setLoaded(true);
  }, [t]);

  const allVerified = docs.length > 0 && docs.every((d) => d.status === 'VERIFIED');
  const anyRejected = docs.some((d) => d.status === 'REJECTED');
  const allIn = docs.length > 0 && docs.every((d) => d.pages.length > 0) && !anyRejected;

  if (loadError) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="max-w-sm w-full bg-white rounded-2xl border border-red-200 p-8 text-center shadow-sm">
          <AlertCircle className="w-10 h-10 text-red-400 mx-auto mb-3" />
          <h2 className="text-base font-bold text-slate-900 mb-1">{t('errors.linkNotValid')}</h2>
          <p className="text-sm text-slate-500">{loadError}</p>
          <Link to="/" className="inline-block mt-5 text-sm font-medium text-indigo-600 hover:underline">{t('done.backHome')}</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Header */}
      <div className="bg-white border-b border-slate-200">
        <div className="max-w-lg mx-auto px-4 py-4 flex items-center gap-3">
          <div className="p-2 bg-indigo-600 rounded-xl">
            <ShieldCheck className="w-5 h-5 text-white" />
          </div>
          <div className="flex-1">
            <p className="text-xs text-slate-500 leading-none">{t('header.appName')}</p>
            <p className="text-sm font-bold text-slate-900 leading-tight">{t('header.portalTitle')}</p>
          </div>
          {/* <LanguageToggle /> hidden for this release — see memory: language-toggle-locations */}
        </div>
      </div>

      <div className="max-w-lg mx-auto px-4 py-8 space-y-5">
        {/* Welcome */}
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <h1 className="text-lg font-bold text-slate-900">
            {ownerName ? t('welcome.greeting', { name: ownerName }) : t('header.portalTitle')}
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            {isApplicant ? t('welcome.instructionsApplicant') : t('welcome.instructions')}
          </p>
        </div>

        {allVerified && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 flex items-center gap-3">
            <BadgeCheck className="w-6 h-6 text-emerald-600 flex-shrink-0" />
            <div>
              <p className="text-sm font-semibold text-emerald-800">{t('allVerified.title')}</p>
              <p className="text-xs text-emerald-700 mt-0.5">{t('allVerified.desc')}</p>
            </div>
          </div>
        )}
        {!allVerified && anyRejected && (
          <div className="bg-red-50 border border-red-200 rounded-2xl p-5 flex items-center gap-3">
            <AlertCircle className="w-6 h-6 text-red-500 flex-shrink-0" />
            <div>
              <p className="text-sm font-semibold text-red-800">{t('needsAttention.title')}</p>
              <p className="text-xs text-red-700 mt-0.5">{t('needsAttention.desc')}</p>
            </div>
          </div>
        )}
        {!allVerified && allIn && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 flex items-center gap-3">
            <CheckCircle2 className="w-6 h-6 text-emerald-600 flex-shrink-0" />
            <div>
              <p className="text-sm font-semibold text-emerald-800">{t('allDone.title')}</p>
              <p className="text-xs text-emerald-700 mt-0.5">{t('allDone.desc')}</p>
            </div>
          </div>
        )}

        <ComplianceDocumentManager
          scope={scope}
          mode="public"
          canEdit
          onChange={setDocs}
          onLoaded={handleLoaded}
        />

        {loaded && (
          <OnboardingBankCard scope={scope} mode="public" bank={bank} canEdit />
        )}

        <p className="text-center text-xs text-slate-400 pb-6">
          {t('footer.contact')}
        </p>
      </div>
    </div>
  );
};

export default StaffDocumentUploadPage;
