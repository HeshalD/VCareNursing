import React, { useState } from 'react';
import { X, Plus } from 'lucide-react';
import PhoneInput from './PhoneInput';
import { formatMobileNumber, toPhoneRows, isBlankPhoneRow, getPhoneRowErrors } from '../../utils/phoneFormat';

const BLANK_ROW = { number: '', name: '' };

/**
 * Editable list of extra contact numbers. `value` is an array of
 * { number, name } objects (the shape stored in *.secondary_phone_numbers);
 * `name` is optional. Legacy plain-string entries are accepted too.
 *
 * Whatever is typed goes to `onChange` immediately, so there is no separate
 * "add" step to forget. That means `value` can hold blank or half-typed rows:
 * on save, the parent must block on getPhoneNumbersError() and send
 * cleanPhoneNumbers() (both in utils/phoneFormat).
 *
 * Pass `primaryNumber` so the login/primary number is flagged as a duplicate.
 */
const PhoneNumbersField = ({ value = [], onChange, primaryNumber = '', disabled = false, className = '' }) => {
  // Rows the user has left: errors stay hidden while a number is still being typed.
  const [touched, setTouched] = useState({});
  const [focusIndex, setFocusIndex] = useState(null);
  // Part of the row keys, so removing a row resets the phone inputs below it.
  const [version, setVersion] = useState(0);

  const saved = toPhoneRows(value);

  if (disabled) {
    const filled = saved.filter(row => !isBlankPhoneRow(row));
    if (filled.length === 0) return <p className={`text-xs text-slate-400 ${className}`}>No additional numbers.</p>;
    return (
      <div className={`flex flex-col gap-1.5 ${className}`}>
        {filled.map(({ number, name }, i) => (
          <p key={i} className="text-xs font-medium text-slate-700">
            {formatMobileNumber(number)}
            {name && <span className="ml-1.5 font-normal text-slate-400">— {name}</span>}
          </p>
        ))}
      </div>
    );
  }

  const rows = saved.length > 0 ? saved : [BLANK_ROW];
  const errors = getPhoneRowErrors(rows, primaryNumber);

  const updateRow = (index, patch) => onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const addRow = () => {
    setFocusIndex(rows.length);
    onChange([...rows, BLANK_ROW]);
  };

  const removeRow = (index) => {
    setTouched({});
    setFocusIndex(null);
    setVersion(v => v + 1);
    onChange(rows.filter((_, i) => i !== index));
  };

  const handleRowBlur = (e, index) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setTouched(prev => ({ ...prev, [index]: true }));
  };

  return (
    <div className={className}>
      <div className="flex flex-col">
        {rows.map((row, index) => {
          const error = touched[index] ? errors[index] : '';
          const canRemove = rows.length > 1 || !isBlankPhoneRow(row);
          return (
            <div key={`${version}-${index}`} onBlur={(e) => handleRowBlur(e, index)}>
              <div className="flex items-start gap-2">
                <div className="flex flex-1 min-w-0 flex-col sm:flex-row gap-2">
                  <div className="w-full sm:flex-1 sm:min-w-[9rem]">
                    <PhoneInput
                      value={row.number}
                      onChange={e => updateRow(index, { number: e.target.value })}
                      placeholder="e.g. 0771234567"
                      aria-label={`Additional phone number ${index + 1}`}
                      autoFocus={focusIndex === index}
                      className={error ? 'vcare-phone-input--error' : ''}
                    />
                  </div>
                  <div className="w-full sm:flex-1 sm:min-w-[9rem]">
                    <input
                      type="text"
                      value={row.name}
                      onChange={e => updateRow(index, { name: e.target.value })}
                      placeholder="Whose number? (optional)"
                      aria-label={`Whose number is additional number ${index + 1}`}
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-100 focus:border-blue-400 transition-colors"
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => removeRow(index)}
                  title="Remove number"
                  aria-label={`Remove additional number ${index + 1}`}
                  className={`flex-shrink-0 p-2.5 text-red-500 hover:text-red-700 ${canRemove ? '' : 'invisible'}`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {/* Always takes up a line: if the message pushed the page down on blur, the
                  Save/Cancel button being clicked would move and the click would be lost. */}
              <p className="min-h-4 mt-0.5 text-xs leading-4 text-red-600">{error}</p>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={addRow}
        disabled={isBlankPhoneRow(rows[rows.length - 1])}
        className="inline-flex items-center gap-1 px-3 py-1.5 bg-slate-100 text-slate-700 rounded-lg text-xs font-medium hover:bg-slate-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Plus className="w-3.5 h-3.5" /> Add another number
      </button>
    </div>
  );
};

export default PhoneNumbersField;
