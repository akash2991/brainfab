'use strict';
// Resolve project names before joining. Never assign a case collision by order.
function projectMap(factories, names) {
  const out = new Map();
  for (const name of names) {
    if (!name || typeof name !== 'string') continue;
    let matches = factories.filter(f => f.langfuseProject === name);
    if (!matches.length) matches = factories.filter(f => f.langfuseProject?.toLowerCase() === name.toLowerCase());
    if (!matches.length && name === 'brainfab') matches = factories.filter(f => f.brainfab && f.id === 'brainfab' && f.langfuseProject === 'brainfab');
    if (matches.length === 1) out.set(name, matches[0].id);
  }
  return out;
}
module.exports={projectMap};
