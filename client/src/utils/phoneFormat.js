import { parsePhoneNumber, isValidPhoneNumber, getCountries, getCountryCallingCode } from 'libphonenumber-js';

/**
 * Formats a list of secondary phone numbers for display. Accepts the current
 * { number, name } object shape as well as legacy plain E.164 strings, and
 * returns a normalized array of { number: <formatted>, name } so callers
 * don't need to branch on the two shapes.
 */
export function formatMobileNumbers(values) {
  if (!Array.isArray(values)) return [];
  return values
    .map(v => (typeof v === 'string' ? { number: v, name: '' } : { number: v?.number || '', name: v?.name || '' }))
    .filter(v => v.number)
    .map(v => ({ number: formatMobileNumber(v.number), name: v.name }));
}

export function formatMobileNumber(value) {
  if (!value) return value;
  try {
    const phone = parsePhoneNumber(String(value), 'LK');
    if (phone) return phone.formatInternational();
  } catch {
    // fall through to raw value
  }
  return value;
}

const CALLING_CODES = new Set(getCountries().map(c => getCountryCallingCode(c)));

// "+94" is what the phone input holds before anyone types a number.
const isBlankNumber = (number) => {
  const digits = number.replace(/\D/g, '');
  return !digits || CALLING_CODES.has(digits);
};

// Older rows may hold local-format numbers ("0771234567"); the phone input needs E.164.
const toE164 = (value) => {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('+')) return raw;
  try {
    return parsePhoneNumber(raw, 'LK').number;
  } catch {
    return raw;
  }
};

/** Rows for PhoneNumbersField: { number, name } objects, including blank and half-typed ones. */
export function toPhoneRows(values) {
  return (Array.isArray(values) ? values : []).map(v => (
    typeof v === 'string'
      ? { number: toE164(v), name: '' }
      : { number: toE164(v?.number), name: v?.name || '' }
  ));
}

export const isBlankPhoneRow = ({ number, name }) => isBlankNumber(number) && !name.trim();

/** One message per row ('' when the row is fine or blank). */
export function getPhoneRowErrors(values, primaryNumber = '') {
  const primary = toE164(primaryNumber);
  const seen = new Set();
  return toPhoneRows(values).map((row) => {
    const { number, name } = row;
    if (isBlankPhoneRow(row)) return '';
    if (isBlankNumber(number)) return `Enter the phone number for "${name.trim()}", or clear the name.`;
    if (!isValidPhoneNumber(number)) return `${number} is not a complete, valid phone number.`;
    if (primary && number === primary) return `${number} is already the primary number.`;
    if (seen.has(number)) return `${number} has been entered twice.`;
    seen.add(number);
    return '';
  });
}

/** First problem in the list, for blocking a save. '' when it is safe to save. */
export function getPhoneNumbersError(values, primaryNumber = '') {
  const message = getPhoneRowErrors(values, primaryNumber).find(Boolean);
  return message ? `Additional phone numbers: ${message}` : '';
}

/** What to send to the API: blank rows dropped, names trimmed. */
export function cleanPhoneNumbers(values) {
  return toPhoneRows(values)
    .filter(row => !isBlankPhoneRow(row))
    .map(({ number, name }) => ({ number, name: name.trim() }));
}
