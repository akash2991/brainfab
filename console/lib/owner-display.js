'use strict';
// Display projection only. Never used for persistence, lookup, notification or logs.
function ownerDisplay(s){if(typeof s!=='string'||s.length>60000||!s.trim())return null;
 // Fail closed on controls, bidi and zero-width/format characters: they can split
 // a credential label so the check below would miss it.
 if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(s))return null;
 const v=s.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g,'[code withheld]').replace(/`[^`\n]+`/g,'[inline content withheld]');
 // Stop at credential labels, including multiline assignments/PEM; do not try
 // to guess where a secret ends. Suppress URLs, local paths and opaque values.
 const flag=/-----BEGIN |\b(?:password|passphrase|passwd|secret|credential|authorization|bearer|token|cookie|mnemonic|recovery phrase|seed phrase|private key|api[ _-]?key|session[ _-]?key|access[ _-]?key|otp|pin)\b/i.exec(v);
 return ((flag?v.slice(0,v.lastIndexOf('\n',flag.index)+1)+'[sensitive content withheld]':v).replace(/(?:[a-z][\w+.-]*:\/\/|~\/|(?<![\w.])\/[\w.-]+\/|\b[A-Za-z]:\\)[^\s)]*/gi,'[reference]').replace(/\b[\w.+-]+@[\w.-]+\.[\w-]+\b/g,'[address withheld]').replace(/(?:[A-Za-z0-9_+\/=.-]{20,}|\b\d{6,}\b)/g,'[value withheld]'));
}
module.exports={ownerDisplay};
