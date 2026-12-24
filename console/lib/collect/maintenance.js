'use strict';
const { run } = require('../util');
const fs = require('node:fs');
const path = require('node:path');

function displayName(f) {
  // FAC-102: brainfab's checkout folder, the factory id, is agent-skills until it is renamed.
  return f.id === 'brainfab' || f.id === 'agent-skills' ? 'Brainfab' : f.name;
}

// Only count saved grade summaries. Case definitions, mtimes and commits are not runs.
function grading(root) {
  const dir = path.join(root,'evals','results');
  try {
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(root),'evals','results')) return null;
    let reports=0,passed=0,total=0,invalid=0;
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (!entry.isFile() || !entry.name.endsWith('.grading.json')) continue;
      try {
        const file=path.join(dir,entry.name);
        if (fs.statSync(file).size > 2e6) { invalid++; continue; }
        const s=JSON.parse(fs.readFileSync(file,'utf8')).summary;
        if (![s.passed,s.failed,s.total].every(n=>Number.isSafeInteger(n)&&n>=0) || s.total===0 || s.passed+s.failed!==s.total) { invalid++; continue; }
        reports++; passed+=s.passed; total+=s.total;
      } catch { invalid++; }
    }
    return {reports,passed,total,invalid};
  } catch { return null; }
}
async function collect(f) {
  const git=(...args)=>run('git',['-C',f.root,...args]);
  const rev=(await git('rev-parse','HEAD')).trim();
  const [raw,tree,log]=await Promise.all([
    git('show',`${rev}:manifest.json`),git('ls-tree','-r','--name-only',rev,'--','evals/cases','skills','agents'),
    git('log','--since=30 days ago','--format=%H','--name-only',rev,'--','skills','agents','evals'),
  ]);
  const m=JSON.parse(raw), files=new Set(tree.split('\n'));
  const skills=m.skills.filter(s=>files.has(`skills/${s}/SKILL.md`));
  const personas=m.personas.filter(s=>files.has(`agents/${s}.md`));
  const changes={skills:new Set(),agents:new Set(),evals:new Set()};
  let commit;
  for(const line of log.split('\n')) {
    if (/^[a-f0-9]{40,64}$/.test(line)) commit=line;
    else if (commit && /^(skills|agents|evals)\//.test(line)) changes[line.split('/')[0]].add(commit);
  }
  return { revision:rev.slice(0,10), skills, personas, cases:skills.filter(s=>files.has(`evals/cases/${s}.json`)),
    changes:Object.fromEntries(Object.entries(changes).map(([k,v])=>[k,v.size])), grades:grading(f.root) };
}
module.exports={collect,displayName,grading};
