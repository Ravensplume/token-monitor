// @ts-check
'use strict';

const { createHmac, randomBytes } = require('node:crypto');

/** @type {typeof import('gpt-tokenizer/encoding/o200k_base') | undefined} */
let encoding;
const literal = { disallowedSpecial: new Set() };
// One worker per trusted source. Keep only exact-text counts across switches,
// never text, tokens, session identifiers or durable lookup keys.
const secret = randomBytes(32);
/** @type {Map<string, number>} */
const counts = new Map();

/** Worker only. Bound BPE work even on long unbroken strings. Each cut can
 * slightly change the estimate. Never split a UTF-16 surrogate pair.
 * @param {string} text
 */
function countText(text) {
  const key = text.length >= 64 ? createHmac('sha256', secret).update(text, 'utf16le').digest('base64') : '';
  const cached = key ? counts.get(key) : undefined;
  if (cached !== undefined) return cached;
  if (!encoding) {
    encoding = require('gpt-tokenizer/encoding/o200k_base');
    encoding.setMergeCacheSize(0);
  }
  let count = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + 1024);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    count += encoding.countTokens(text.slice(start, end), literal);
    start = end;
  }
  if (key) {
    if (counts.size >= 4096) {
      const oldest = counts.keys().next().value;
      if (oldest) counts.delete(oldest);
    }
    counts.set(key, count);
  }
  return count;
}

module.exports = { countText };
