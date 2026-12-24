'use strict';
// Mask the credential itself, never the message around it. Only well-known
// token shapes and explicit `name: value` secrets are recognized.
const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, () => '[masked private key]'],
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n)(?:[A-Za-z0-9+/=]{16,}\r?\n?)+/g, (_, head) => head + '[masked]\n'],
  [/\b(Bearer|Basic|Token)(\s+)[A-Za-z0-9._~+/=-]{16,}/g, (_, kind, gap) => `${kind}${gap}[masked]`],
  [/\b(?:sk|pk)-(?:ant-|proj-|lf-)?[A-Za-z0-9_-]{16,}/g, () => '[masked]'],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g, () => '[masked]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, () => '[masked]'],
  [/\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g, () => '[masked]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => '[masked]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, () => '[masked]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, () => '[masked]'],
  // A secret-named key, also with a prefix (AWS_SECRET_ACCESS_KEY, DB_PASSWORD) or JSON-quoted ("api_key": "...").
  [/(?<![A-Za-z0-9])((?:[A-Za-z0-9]{1,40}[_-]){0,6}(?:password|passwd|passphrase|secret|client[_-]?secret|api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|auth[_-]?token|token)["']?)(\s*[:=]\s*)(["']?)((?=[^\s"']*[\d_\-+/=&])[^\s"']{8,})\3/gi,
    (_, name, sep, quote) => `${name}${sep}${quote}[masked]${quote}`],
];

function maskCredentials(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const [re, fn] of PATTERNS) out = out.replace(re, fn);
  return out;
}

module.exports = { maskCredentials };
