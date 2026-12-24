'use strict';
// The megafactory's registry: the factories it pulls from. It lives outside the
// repository (paths are per machine) at $CONSOLE_HOME/factories.json.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { envValue } = require('./util');

const { userPath } = require('../../scripts/lib/legacy-names');

// The registry stays where an earlier console wrote it until it is moved by hand (migration, FAC-102).
const home = () => process.env.CONSOLE_HOME || userPath(path.join(os.homedir(), '.config', 'brainfab', 'console'), path.join(os.homedir(), '.config', 'agent-brain', 'console'));
const file = () => path.join(home(), 'factories.json');

function load() {
  // migration (FAC-102): a registry written before @@RENAME@@ marks the brainfab source with `brain`.
  const normalize = f => (f && f.brain !== undefined && f.brainfab === undefined ? (({ brain, ...rest }) => ({ ...rest, brainfab: brain }))(f) : f);
  try { return (JSON.parse(fs.readFileSync(file(), 'utf8')).factories || []).map(normalize); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new Error(`cannot read ${file()}: ${e.message}`);
  }
}

function save(factories) {
  fs.mkdirSync(home(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ factories }, null, 2) + '\n');
  fs.renameSync(tmp, file());
}

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function repoOf(root) {
  try {
    const url = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /github\.com[^:/]*[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    return m ? m[1] : null;
  } catch { return null; }
}

// Registers a factory. Everything not given is derived from the checkout:
// the GitHub repository from its origin, the Linear team from its .env.
function register(root, opts = {}) {
  root = path.resolve(root);
  if (!fs.existsSync(path.join(root, '.git'))) throw new Error(`${root} is not a git checkout`);
  const factories = load();
  const name = opts.name || path.basename(root);
  const id = slug(name);
  const entry = {
    id, name, root,
    repo: opts.repo || repoOf(root),
    linearTeam: opts.linearTeam || envValue(path.join(root, '.env'), 'LINEAR_TEAM'),
    // Where the Linear key is read from at collection time. The key is never stored here.
    linearKeyFrom: path.resolve(opts.linearKeyFrom || path.join(root, '.env')),
    langfuseProject: opts.langfuseProject || path.basename(root),
    brainfab: !!opts.brainfab,
  };
  const i = factories.findIndex(f => f.id === id || f.root === root);
  if (i >= 0) factories[i] = entry; else factories.push(entry);
  save(factories);
  return entry;
}

function unregister(idOrRoot) {
  const factories = load();
  const rest = factories.filter(f => f.id !== idOrRoot && f.root !== path.resolve(idOrRoot));
  if (rest.length === factories.length) throw new Error(`no factory "${idOrRoot}" is registered`);
  save(rest);
}

module.exports = { load, register, unregister, file };
