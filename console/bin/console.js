#!/usr/bin/env node
'use strict';
// The megafactory console.
//   console register <path> [--name N] [--repo owner/name] [--linear-team KEY] [--linear-key-from FILE] [--langfuse-project NAME] [--brainfab]
//   console unregister <id|path>
//   console list
//   console snapshot            print the snapshot as JSON
//   console serve [--port N]    serve the page on localhost
const registry = require('../lib/registry');

function parse(argv) {
  const pos = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--brainfab') opts.brainfab = true;
    // migration (FAC-102): --brain was this flag's name before 7.0.0; it still works, with a warning, until a major release after 7.x.
    else if (a === '--brain') { opts.brainfab = true; process.stderr.write('console: --brain is now --brainfab\n'); }
    else if (a.startsWith('--')) { if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`); opts[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i]; }
    else pos.push(a);
  }
  return { pos, opts };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opts } = parse(rest);
  if (cmd === 'register') {
    if (!pos[0]) throw new Error('register needs the path of a checkout');
    console.log(JSON.stringify(registry.register(pos[0], opts), null, 2));
  } else if (cmd === 'unregister') {
    if (!pos[0]) throw new Error('unregister needs an id or a path');
    registry.unregister(pos[0]); console.log(`unregistered ${pos[0]}`);
  } else if (cmd === 'list') {
    for (const f of registry.load()) console.log(`${f.id}${f.brainfab ? ' (brainfab)' : ''}\t${f.root}\trepo=${f.repo || '-'}\tlinear=${f.linearTeam || '-'}`);
  } else if (cmd === 'snapshot') {
    console.log(JSON.stringify(await require('../lib/snapshot').build(), null, 2));
  } else if (cmd === 'serve') {
    const port = Number(opts.port || process.env.CONSOLE_PORT || 4517);
    await require('../server').serve({ port });
    console.log(`console: http://localhost:${port}  (registry: ${registry.file()})`);
  } else {
    console.log('usage: console register|unregister|list|snapshot|serve   (see the header of bin/console.js)');
    if (cmd && cmd !== '--help' && cmd !== 'help') process.exitCode = 2;
  }
}

main().catch(e => { console.error(`console: ${e.message}`); process.exitCode = 1; });
