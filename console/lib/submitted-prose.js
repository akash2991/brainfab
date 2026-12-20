'use strict';
// Complete, bounded public request forms only. Never echo a token merely because
// it looks like English: passwords, names and recovery phrases can be words too.
// Return the approved rendering, not a filtered copy of an arbitrary string.
const forms=new Map();
for(const subject of ['prompt','reply','timeline','status','update','work','intent'])for(const lead of ['please show my new ','show my ','please check the ','why is my ','when will my ']){
 const end=lead==='why is my '?' not visible?':lead==='when will my '?' appear?':'';
 for(const suffix of end?[end]:['',' immediately','.']){const form=lead+subject+suffix;forms.set(form,form);}
}
for(const s of ['update?','any update?','please show the latest update','when i type the prompt..why itsnt immediately visible?'])forms.set(s,s);
function submittedProse(raw,role,parts){if(role!=='user'||!Array.isArray(parts)||parts.length!==1||parts[0]?.type!=='text'||parts[0].text!==raw||!forms.has(raw))return null;return {text:forms.get(raw),visibility:'local-prose'};}
module.exports={submittedProse};
