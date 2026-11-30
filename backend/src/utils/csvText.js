// Helpers that make the master-data CSV export/import safe for Burmese (and any
// other non-ASCII) text.
//
// Export: Excel only reads a CSV as UTF-8 when the file starts with a UTF-8
// BOM - without it Excel guesses the Windows codepage and Burmese turns into
// mojibake.
//
// Import: files arrive in several shapes depending on how they were saved:
//   - "CSV UTF-8" from Excel / our own export  -> UTF-8 with a BOM
//   - Google Sheets / LibreOffice              -> UTF-8 without a BOM
//   - Excel "Unicode Text"                     -> UTF-16LE with a BOM, tab separated
//   - plain Excel "CSV (Comma delimited)"      -> Windows codepage; Burmese is
//     already lost (saved as "?") before it ever reaches us
// csv-parser on its own treats a BOM as part of the first header (so "id" became
// "﻿id" and was silently dropped) and can't decode UTF-16 at all.

const UTF8_BOM = '﻿';

class CsvEncodingError extends Error {}

const decodeCsvBuffer = (buffer) => {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buffer.subarray(3));
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buffer.subarray(2));
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    // Node's TextDecoder has no utf-16be; swap byte pairs and decode as LE.
    const body = Buffer.from(buffer.subarray(2, buffer.length - (buffer.length % 2)));
    body.swap16();
    return new TextDecoder('utf-16le').decode(body);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (error) {
    throw new CsvEncodingError(
      'This file is not saved as UTF-8, so Burmese text cannot be read. In Excel use File > Save As > "CSV UTF-8 (Comma delimited) (*.csv)" and import again.'
    );
  }
};

// Excel's "Unicode Text" export is tab separated; everything else is commas.
const detectSeparator = (text) => {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const tabs = (firstLine.match(/\t/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  return tabs > commas ? '\t' : ',';
};

const withBom = (csvText) => `${UTF8_BOM}${csvText}`;

// The Sample CSV labels each header "name (required)" / "phone (optional)";
// import strips that label so the filled-in sample imports as-is.
const HEADER_LABEL = /\s*\((required|optional)\)\s*$/i;
const labelHeader = (column, required) => `${column} (${required ? 'required' : 'optional'})`;
const normalizeHeader = (header) => String(header).trim().replace(HEADER_LABEL, '').trim();

module.exports = {
  CsvEncodingError,
  decodeCsvBuffer,
  detectSeparator,
  withBom,
  labelHeader,
  normalizeHeader,
  UTF8_BOM,
};
