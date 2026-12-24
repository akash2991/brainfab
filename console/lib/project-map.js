'use strict';
// Resolve project names before joining. Never assign a case collision by order.
// FAC-102: agent-skills is the folder's name until it is renamed.
const BRAINFAB_IDS = ['brainfab', 'agent-skills'];

function projectMap(factories, names) {
  const out = new Map();
  for (const name of names) {
    if (!name || typeof name !== 'string') continue;
    let matches = factories.filter(f => f.langfuseProject === name);
    if (!matches.length) matches = factories.filter(f => f.langfuseProject?.toLowerCase() === name.toLowerCase());
    // A factory's id and default Langfuse project are its folder's name. FAC-102: brainfab's checkout is still the folder
    // agent-skills until it is renamed, so both ids are brainfab.
    if (!matches.length && name === 'brainfab') matches = factories.filter(f => f.brainfab && BRAINFAB_IDS.includes(f.id) && f.langfuseProject === f.id);
    if (matches.length === 1) out.set(name, matches[0].id);
  }
  return out;
}
module.exports={projectMap};
