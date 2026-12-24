'use strict';

// Branch guard (FAC-47): the shell check, both harness adapters, the settings registration, and the pull that ships it.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const { checkCommand, checkArgv } = require('../runtime/guard/guard.cjs');
const piExtension = require('../runtime/guard/pi.cjs');
const { CLAUDE_GUARD_COMMAND, CLAUDE_GUARD_MATCHER, PI_GUARD_EXTENSION, AGY_HOOK_NAME, AGY_GUARD_MATCHER, AGY_GUARD_COMMAND, checkGuardSettings, withGuard, installGuard } = require('./lib/guard-install');

const dirs = [];
test.after(() => { for (const dir of dirs.reverse()) fs.rmSync(dir, { recursive: true, force: true }); });
function tmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `branch-guard-${name}-`));
  dirs.push(dir);
  return dir;
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };

// Each line is one command; every one must be refused.
const LONG = 'a '.repeat(30000);
const BLOCKED = [
  // Round 2 (Opus): a guarded command in a git or gh command's quoted argument, fed to a shell; an option whose value can split.
  "git for-each-ref --format='git branch -D %(refname:short)' refs/heads/feature | sh",
  "git branch --merged main --format='git branch -d %(refname:short)' | grep -v main | bash",
  "eval \"$(git for-each-ref --format='git branch -D %(refname:short)' refs/heads/feature)\"",
  "bash -c \"$(git for-each-ref --format='git branch -D %(refname:short)' refs/heads/feature)\"",
  "sh <(git for-each-ref --format='git worktree remove %(refname:short)' refs/heads/feature)",
  "gh pr list --json number --jq '.[] | \"gh pr merge \\(.number) --squash --delete-branch\"' | sh",
  "git --git-dir=$X branch",
  "GIT_CONFIG_COUNT=1",
  "echo \"git branch -D x\" | xargs -L1 sh -c",
  // Round 2: push delete flags in every spelling; git in command position after a keyword or a wrapper.
  'git push -qd . victim', 'git push --del . victim', 'git push --mir ../other', 'if git $A; then echo; fi', 'time git $A', 'sudo git $A', 'find . -exec git $A \\;', 'find . -exec sh -c \'echo "$1"\' _ {} \\; -exec git $A \\;', 'gh pr merge 5 -sd', 'sudo -u deploy git $A', 'sudo -iu deploy gh $A', 'find . -exec env git $A \\;', 'find . -exec timeout 5 git $A {} +', 'sudo -nu deploy git $A', 'sudo -Hu deploy git $A', 'sudo -udeploy git $A', 'sudo -u deploy /usr/bin/git $A', 'env -u X A=1 git $A', 'nice -n 5 git $A', 'timeout -s KILL 5 git $A', 'xargs -I {} git $A', '"$RUNNER" git $A', 'sudo env git $A', 'timeout 5 git $A', 'sudo -n git $A', 'xargs -I{} git $A', 'find . -name x -exec git $A {} +', 'ls | xargs -n1 gh', 'time -p git $A', 'find . -exec sh -c \'echo "$@"\' _ {} + -exec git $A \\;', 'gh pr merge 5 -t$TITLE',
  // Round-1 synthesis: words after an env split string, an unquoted option value that can split, local push destinations.
  'env -S "git branch" -D victim', 'gh pr merge 5 -t $TITLE', 'gh pr merge 5 --body=$B', 'git push --repo=. --delete victim', 'git push --repo . :victim', 'git push repos/local.git :victim',
  'env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0="branch -D" git x v', 'export GIT_CONFIG_PARAMETERS="\'alias.x=branch -D\'"; git x v',
  'sudo git branch -D x', 'bash -o pipefail -c "git branch -D x"', 'bash -c \'git branch -D "$1"\' _ victim',
  // Round-1 review: an unknown subcommand, the script after `-c`, git's own programs, update-ref with a zero value, a push
  // into the local repository, config through the environment, an arithmetic command, a command name in a variable.
  "git {branch,-D,victim}",
  "git $(echo branch -D victim)",
  "git `echo branch -D victim`",
  "f() { git \"$@\"; }; f branch -D victim",
  "echo \"branch -D victim\" | xargs git",
  "echo \"worktree remove ../wt\" | xargs git",
  "A=\"branch -D victim\"; git $A",
  "printf 'pr merge 5 -d' | xargs gh",
  "git $SUB victim",
  "gh $A",
  "gh pr $ACTION 5",
  "bash -c -- 'git branch -D victim'",
  "bash -c -x 'git branch -D victim'",
  "bash -o pipefail -c 'git branch -D victim'",
  "\"$(git --exec-path)/git-branch\" -D victim",
  "/usr/libexec/git-core/git-branch -D victim",
  "git-worktree remove ../x",
  "git-update-ref -d refs/heads/x",
  "git update-ref refs/heads/victim 0000000000000000000000000000000000000000",
  "git push . --delete victim",
  "git push . :victim",
  "git push \"$R\" :victim",
  "git push ../other +:victim",
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0=\"branch -D\" git x victim",
  "GIT_CONFIG_PARAMETERS=\"'alias.x=branch -D'\" git x victim",
  "(( a = 1 << 2 ))\ngit branch -D victim",
  "((git branch -D x); true)",
  "((git branch -D x); (true))",
  "git -c core.fsmonitor=\"git branch -D victim; false\" status",
  "X=\"git branch -D v\"; $X",
  "CMD=\"git branch -D x\"; eval $CMD",
  "CMD=\"git branch -D x\"; bash -c \"$CMD\"",
  "echo \"git branch -D x\" | sh",
  "X=\"git worktree prune\"; \"$@\"",
  "gh pr merge 5 -t \"$T\" -d",
  "gh pr merge 5 \"$FLAG\"",
  "gh pr merge 5 --body \"$B\" --delete-branch",
  `echo ${LONG}; git branch -D x`,
  // The 2026-11-15 slip, verbatim.
  'git worktree remove .../langfuse-fac7 && git branch -d "$B" || git branch -D "$B"',
  'gh pr merge 35 --merge --delete-branch --match-head-commit abc123',
  // A shell after a command that can run its arguments is still a shell.
  'sudo bash -c "git branch -D x"', 'FOO=1 bash -c "git branch -D x"', 'git bisect run bash -c "git branch -D x"', 'git branch -D bash',
  // git branch delete flags
  'git branch * x',
  'git -calias.x=status x',
  'git -c alias.x="branch -D" x topic',
  'git branch -d feature', 'git branch -D feature', 'git branch --delete feature', 'git branch --del feature',
  'git branch -df feature', 'git branch -rd origin/feature', 'git branch -v -D feature',
  'git -C ../repo branch -D feature', 'git --git-dir=.git branch -D x', 'git -c core.pager=cat branch -D x', 'git --no-pager branch -D x',
  '/usr/bin/git branch -D x', 'GIT_TRACE=1 git branch -D x', 'env FOO=1 git branch -D x', 'sudo -u bob git branch -D x', 'command git branch -D x',
  'nohup git branch -D x &', 'time git branch -D x', '! git branch -D x', 'if true; then git branch -D x; fi',
  'for b in a b; do git branch -D $b; done', 'f() { git branch -D x; }; f', '(git branch -D x)', '{ git branch -D x; }',
  'git status; git branch -D x', 'git status\ngit branch -D x', 'git fetch | git branch -D x', 'git fetch & git branch -D x',
  'git br\\\nanch -D x', 'git "branch" "-D" x', "git 'branch' '-D' x", 'git b\\ranch -\\D x',
  // values the shell only knows when it runs
  'git branch "$FLAG" x', 'git branch $FLAG x', 'git branch ${FLAG} x', 'git branch "$(echo -D)" x', 'git branch `echo -D` x',
  "git branch $'-D' x", 'git branch -{D,x} y', 'G=git; $G branch -D x', '"$GIT" branch -D x', 'git $SUB -D x',
  'echo feature | xargs git branch -D', 'git branch --merged | xargs git branch -d', 'printf "%s" x | xargs -I{} git branch {}',
  // commands inside substitutions and strings that a shell runs
  'x=$(git branch -D foo)', 'echo "$(git branch -D foo)"', 'echo `git branch -D foo`', 'diff <(git branch -D x) /dev/null',
  'echo $(( $(git branch -D x) + 1 ))', 'echo ${X:-$(git branch -D x)}',
  'bash -c "git branch -D x"', 'bash -lc \'git branch -D x\'', 'sh -ec "git branch -D x"', 'zsh -c "git worktree remove ../x"',
  'su -c "git branch -D x" me', 'eval git branch -D x', 'eval "git branch -D x"', 'env -S "git branch -D x"', 'watch -n 5 git worktree prune',
  'cat <<EOF | bash\ngit branch -D x\nEOF', 'bash <<\'EOF\'\ngit worktree remove ../x\nEOF', 'echo "git branch -D x" | sh', 'bash -c "$CMD git branch -D"',
  'cat <<EOF\n$(git branch -D x)\nEOF', 'cat <<EOF\n`git branch -D x`\nEOF', 'bash -c "bash -c \\"git branch -D x\\""',
  // worktrees and refs
  'git worktree remove ../x', 'git worktree remove --force ../x', 'git worktree prune', 'git worktree prune -n',
  'git -C .. worktree remove x', 'git worktree "$OP" ../x', 'git update-ref -d refs/heads/x', 'git update-ref -d refs/heads/x abc',
  'git update-ref --stdin < cmds', 'echo "delete refs/heads/x" | git update-ref --stdin', 'git update-ref -m why -d refs/heads/x',
  // gh
  'gh pr merge 1 -d', 'gh pr merge 1 --merge -d', 'gh pr merge 1 -md', 'gh pr merge 1 -sd', 'gh pr merge 1 --delete-branch=true',
  'gh pr merge --delete-branch', 'gh pr -R o/r merge 1 -d', 'gh pr merge -R o/r 1 --delete-branch', 'gh pr merge 1 --merge "$FLAGS"',
  'GH_TOKEN=x gh pr merge 1 -d', 'gh pr merge 1 -m && git branch -d x',
  'gh pr merge 46 --merge "$(printf \'a -d b\')"', // a substituted value that is not an option's value could be -d
  // inline aliases, and text that cannot be parsed but names the commands
  'git -c alias.nuke="branch -D" nuke x', 'git -c "$ALIAS" nuke x', 'git -c "${P}credential.helper=x" push origin feat', 'git -c credential.helper=$VAL push origin feat', 'git -c include.path="$CFG" status', 'git -c"$ALIAS" nuke x', 'git -c credential.helper="!f() { echo $(git branch -D x); }; f" push origin feat', 'X="git branch -D x"; git -c credential.helper="!$X" push origin feat',
  'git -c credential.helper="!f() { echo username=x-access-token; echo password=$(gh auth token); }; f" push origin feat', 'git -c credential.helper="!$CMD" push origin feat', 'git -c credential.helper="!f() { $CMD; }; f" push origin feat', 'git -c credential.helper="$HELPER" push origin feat',
  'git --config-env=credential.helper=HELPER push origin feat', 'git --config-env=core.fsmonitor=EVIL status', 'git -c filter.x.process=/tmp/evil status',
  'git -c core.fsmonitor=/tmp/evil status', 'git -c core.fsmonitor="$CMD" status', 'git -c core.pager="$CMD" log', 'git -c core.sshCommand="$CMD" fetch', 'git -c core.editor="$CMD" commit', 'git -c diff.external="$CMD" diff',
  'git -c credential.helper=mycustomhelper push origin feat',
  'set -- user worktree prune; git -c user.name="$@"', 'set -- user worktree prune; git -c user.name="${unsetvar:-$@}"', 'git -c user.name="${@}" status', 'git -c user.name="${arr[@]}" status', 'git -c user.name="${unsetvar:-${arr[@]}}" status', 'gh pr merge 5 --squash -t"$@"',
  'gh pr merge 52 -d=true', 'gh pr merge 52 -sd=true', 'gh pr merge 52 -d=1', 'gh pr merge 52 -ds=false',
  'git branch -D "unterminated', 'gh pr merge 1 -d "unterminated',
];

// Every one must run.
const ALLOWED = [
  // Round 2 (Opus): a quoted value attached to a git or gh option; process substitution as a redirect target.
  "git --work-tree=\"$WT\" status",
  "git --git-dir=\"$HOME/.dotfiles\" --work-tree=\"$HOME\" status",
  "gh --repo=\"$R\" pr view 5",
  "while read b; do echo \"$b\"; done < <(git branch --list)",
  "ls | xargs -L1 sh -c",
  // Round 2: `git` as data in another program's arguments, positional parameters after a -c script, a checked git after a keyword.
  'git push -odeploy ../mirror HEAD', 'gh pr merge 5 --squash -t"Update"', 'find . -exec sh -c \'echo "$1"\' _ git branch -D {} \\;',
  'time -p git status', 'find . -exec sh -c \'echo "$@"\' _ {} + -print',
  'git ls-files | xargs grep -n git', 'git ls-files \'*.md\' | xargs grep -n gh', 'sudo grep git "$F"', 'timeout 30 npm view git "$FIELD"', 'timeout 30 grep -c git "$LOG"',
  'sudo -u deploy git status', 'find . -exec env grep git {} +', 'sudo -nu deploy git status', 'sudo -nu deploy grep git "$F"', 'sudo -udeploy grep git "$F"', 'sudo /usr/bin/grep git "$F"', 'sudo -u deploy grep git "$F"', 'xargs -n 1 grep git', 'env A=1 node tool.js git "$M"',
  'git push -q . HEAD:refs/heads/new', 'git push -d origin old', 'npm view git "$FIELD"', 'node -e \'console.log(process.argv.slice(1))\' git "$MODE"',
  'bash -c \'printf "%s\\n" "$@"\' _ git branch -D example', 'if git branch --show-current; then eval "$(ssh-agent -s)"; fi', 'gh pr merge 5 --squash -t"$TITLE"',
  // Round-1 synthesis: data is not a command.
  'sudo git branch feature/bash', 'echo git branch -D example', 'bash -c \'printf "%s" "$1"\' _ "git branch -D example"', 'rg GIT_CONFIG_COUNT',
  'git update-ref refs/heads/new HEAD 0000000000000000000000000000000000000000', 'git push git@github.com:a/b.git :old', 'env -S "git status" --short',
  'gh pr merge 5 --squash --body="$BODY"', 'node tool.js GIT_CONFIG_COUNT=1',
  // Round-1 review: a script file beside a git command, an option value that is never a flag, a harmless unknown command.
  "git worktree add ../wt -b feat && cd ../wt && bash scripts/setup.sh",
  "git switch -c fix/branch-guard && bash scripts/check.sh",
  "git worktree list && sh -e scripts/test.sh",
  "eval \"$(ssh-agent -s)\" && git worktree list",
  "git branch --show-current; bash -c \"echo $HOME\"",
  "gh pr merge 12 --squash -t \"$TITLE\"",
  "gh pr merge 12 --squash -b \"$BODY\"",
  "gh pr merge 46 --merge --body \"$(printf 'a -d b')\"",
  "gh pr merge 5 --squash --match-head-commit \"$SHA\"",
  "git update-ref refs/heads/x abc",
  "git push origin :old-remote-branch",
  "git push -u origin \"$(git branch --show-current)\"",
  "git push . HEAD:refs/heads/new",
  "(( a = 1 << 2 ))\ngit status",
  "for i in 1 2; do (( n++ )); done; git branch --list",
  "\"$BIN\" --version",
  "$EDITOR notes.md",
  "git branch --show-current; $RUNNER test",
  "B=$(git branch --show-current); echo \"$B\"",
  "gh api \"$URL\"",
  "gh pr view \"$N\"",
  "git checkout \"$B\"",
  "git worktree list | xargs echo",
  "find . -name \"*.js\" | xargs git add",
  "git -c user.name=x commit -m \"about git branch\"",
  "git -c credential.helper='!gh auth git-credential' push origin feat",
  'git -c credential.helper="" -c credential.helper=store push origin feat',
  'git -c http.extraHeader="Authorization: Bearer $TOKEN" push origin feat',
  'git --config-env=http.extraHeader=AUTH_HDR push origin feat',
  'git -c user.name="$NAME" commit -m "chore: update"',
  'git -C"$DIR" status',
  `echo ${LONG}`,
  // A script file is not read, even when the line names a guarded command elsewhere.
  'echo "see the git branch docs" && bash scripts/setup.sh',
  // A shell's name as data: a branch name, a path, a search pattern.
  'git branch --list | grep -v bash', 'git branch feature/bash', 'git worktree add ../bash -b feature/bash', 'git checkout -b eval', 'which bash && git branch --list', 'GIT_PAGER=cat git branch feature/bash',
  'git status', 'git branch', 'git branch -a', 'git branch -vv', 'git branch -r', 'git branch --list "FAC-*"', 'git branch --show-current',
  'git branch --merged origin/main', 'git branch --contains abc', 'git branch -m old new', 'git branch new-branch', 'git branch new main',
  'git branch --edit-description', 'git branch -- -D', 'git checkout -b "$B" origin/main', 'git switch -c "$B"', 'git worktree add ../x -b y',
  'git worktree add -b "$B" "../$B" origin/main', 'git worktree list', 'git worktree list --porcelain', 'git worktree lock ../x',
  'git update-ref refs/heads/x abc', 'git log --oneline -5', 'git commit -m "fix: drop the git branch -D fallback"',
  'git commit -m "$(cat <<\'EOF\'\nfix: never git branch -D\n\nCo-Authored-By: x\nEOF\n)"',
  'gh pr merge 46 --merge --match-head-commit 88d332b', 'gh pr merge 46 -m', 'gh pr merge 46 --merge --delete-branch=false', 'gh pr merge 46 -d=false', 'gh pr merge 46 -sd=false', 'gh pr merge 46 -t=delete', 'git -c user.name="${arr[0]}" status',
  'gh pr view 46 --json state', 'gh pr create -d --title t --body b', 'gh pr create --title "x" --body "$(cat <<\'EOF\'\nRun git branch -D x, gh pr merge --delete-branch\nEOF\n)"',
  'gh pr create --body-file body.md', 'gh pr list', 'gh api repos/o/r/pulls/1',
  'echo "git branch -D x"', 'echo git branch', 'printf "%s\\n" "gh pr merge 1 -d"', 'grep -rn "worktree remove" docs', 'rg "update-ref -d"',
  'cat > notes.md <<\'EOF\'\ngit branch -D x\ngh pr merge --delete-branch\nEOF', 'cat <<EOF > notes.md\ngit branch -D x\nEOF',
  'node skills/development-setup/scripts/agent-env.js teardown FAC-1-x --owner a',
  'node skills/git-workflow-and-versioning/scripts/merge-pr.js 46', 'bash scripts/build.sh', 'sh -c "npm test"', 'bash -c "git status"',
  'cd "$W" && git status && git log --oneline -3', 'for f in *.js; do node --check "$f"; done', 'echo $PATH', 'ls -la # git branch -D x',
  'x=1; echo $((x + 1))', 'git branch --merged | grep -v main', 'npm run build 2>&1 | tail -5', 'git diff > out.patch',
  'echo "$(git branch --show-current)"', 'eval "$(ssh-agent -s)"',
];

test('the guard refuses a branch delete, worktree removal and merge --delete-branch written as a command, through wrappers and unknown values', () => {
  for (const command of BLOCKED) {
    const refusal = checkCommand(command);
    assert.ok(refusal, `should block: ${JSON.stringify(command)}`);
    assert.match(refusal, /merge-pr\.js/);
    assert.match(refusal, /agent-env\.js teardown/);
  }
});

test('the guard lets ordinary commands run, including text that only mentions the blocked commands', () => {
  for (const command of ALLOWED) assert.equal(checkCommand(command), null, `should allow: ${JSON.stringify(command)}`);
  // A very long line is not parsed, so the check cannot outlast the hook's timeout.
  const started = Date.now();
  assert.equal(checkCommand(`echo ${'a '.repeat(400000)}`), null);
  assert.ok(Date.now() - started < 5000, 'a very long command is answered quickly');
  assert.equal(checkCommand(undefined), null);
});

test('an unknown value is named in the refusal so the agent can write it literally', () => {
  assert.match(checkCommand('git branch "$FLAG" x'), /write it literally/);
  assert.doesNotMatch(checkCommand('git branch -D x'), /write it literally/);
});

function hook(input, env = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, 'runtime/guard/claude-hook.cjs')], { input, encoding: 'utf8', env: { ...process.env, ...env } });
}
const decision = res => (res.stdout.trim() ? JSON.parse(res.stdout).hookSpecificOutput : null);

test('the Claude hook denies a refused command and stays silent for an allowed one', () => {
  const blocked = hook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git branch -D x' } }));
  assert.equal(blocked.status, 0);
  assert.equal(decision(blocked).permissionDecision, 'deny');
  assert.equal(decision(blocked).hookEventName, 'PreToolUse');
  assert.match(decision(blocked).permissionDecisionReason, /branch guard/);
  const allowed = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }));
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout, '');
  const noCommand = hook(JSON.stringify({ tool_name: 'Monitor', tool_input: {} }));
  assert.equal(noCommand.status, 0);
  assert.equal(noCommand.stdout, '');
});

test('the Claude hook denies a tool call it cannot read', () => {
  const res = hook('not json');
  assert.equal(res.status, 0);
  assert.equal(decision(res).permissionDecision, 'deny');
});

test('the registered Claude command blocks (exit 2) when the guard file is missing or crashes', () => {
  const project = tmpDir('claude-cmd');
  const run = () => spawnSync('sh', ['-c', CLAUDE_GUARD_COMMAND], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: project } });
  assert.equal(run().status, 2, 'a missing guard must block');
  fs.mkdirSync(path.join(project, '.agent-brain/guard'), { recursive: true });
  for (const f of ['guard.cjs', 'claude-hook.cjs', 'pi.cjs']) fs.copyFileSync(path.join(ROOT, 'runtime/guard', f), path.join(project, '.agent-brain/guard', f));
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '');
  fs.writeFileSync(path.join(project, '.agent-brain/guard/guard.cjs'), 'throw new Error("broken")');
  assert.equal(run().status, 2, 'a crashing guard must block');
});

test('the Pi extension blocks a refused bash call and ignores other tools', () => {
  let handler;
  piExtension({ on(event, fn) { assert.equal(event, 'tool_call'); handler = fn; } });
  const blocked = handler({ toolName: 'bash', input: { command: 'gh pr merge 1 --delete-branch' } });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /branch guard/);
  assert.equal(handler({ toolName: 'bash', input: { command: 'git status' } }), undefined);
  assert.equal(handler({ toolName: 'read', input: { path: 'git branch -D x' } }), undefined);
  assert.equal(handler({ toolName: 'bash', input: {} }), undefined);
});

test('registration keeps every other setting, replaces an old guard entry in place, and is idempotent', () => {
  const langfuse = { type: 'command', command: 'node "$HOME/.cache/agent-brain/bootstrap/bootstrap-claude.cjs"', timeout: 8 };
  const own = { type: 'command', command: 'node my-hook.js' };
  const vendored = { type: 'command', command: 'node ./vendor/runtime/guard/claude-hook.cjs' };
  // A project command that runs the guard and then something of its own is the project's, not this installer's.
  const audited = { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.agent-brain/guard/claude-hook.cjs" && node audit.cjs' };
  const current = {
    claude: { enabledPlugins: { x: true }, hooks: { SessionStart: [{ hooks: [langfuse] }], PreToolUse: [
      { matcher: '^(?:Agent|Task|Skill)$', hooks: [langfuse] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: CLAUDE_GUARD_COMMAND, timeout: 3 }, own] },
      { matcher: 'Edit', hooks: [own] },
      { matcher: 'Bash', hooks: [vendored, audited] },
    ] } },
    pi: { packages: ['npm:x'], extensions: ['../.agent-brain/observability/pi.js', PI_GUARD_EXTENSION, 'mine.ts', PI_GUARD_EXTENSION, './vendor/runtime/guard/pi.cjs'] },
  };
  const next = withGuard(current);
  assert.deepEqual(next.claude.enabledPlugins, { x: true });
  assert.deepEqual(next.claude.hooks.SessionStart, current.claude.hooks.SessionStart);
  assert.deepEqual(next.claude.hooks.PreToolUse, [
    { matcher: '^(?:Agent|Task|Skill)$', hooks: [langfuse] },
    { matcher: CLAUDE_GUARD_MATCHER, hooks: [{ type: 'command', command: CLAUDE_GUARD_COMMAND, timeout: 10 }] },
    { matcher: 'Bash', hooks: [own] },
    { matcher: 'Edit', hooks: [own] },
    // A file of the same name somewhere else is the project's own hook and stays.
    { matcher: 'Bash', hooks: [vendored, audited] },
  ]);
  assert.deepEqual(next.pi, { packages: ['npm:x'], extensions: ['../.agent-brain/observability/pi.js', PI_GUARD_EXTENSION, 'mine.ts', './vendor/runtime/guard/pi.cjs'] });
  assert.deepEqual(withGuard(next), next, 'a second registration changes nothing');
  assert.deepEqual(withGuard({ claude: {}, pi: {} }), {
    claude: { hooks: { PreToolUse: [{ matcher: CLAUDE_GUARD_MATCHER, hooks: [{ type: 'command', command: CLAUDE_GUARD_COMMAND, timeout: 10 }] }] } },
    pi: { extensions: [PI_GUARD_EXTENSION] },
    agy: { [AGY_HOOK_NAME]: { PreToolUse: [{ matcher: AGY_GUARD_MATCHER, hooks: [{ type: 'command', command: AGY_GUARD_COMMAND, timeout: 10 }] }] } },
  });
});

test('Antigravity hook denies guarded commands, denies malformed/missing-command run_command and startup errors, and explicitly allows safe calls', () => {
  const hook = path.join(ROOT, 'runtime/guard/agy-hook.cjs');
  const run = input => spawnSync(process.execPath, [hook], { input, encoding: 'utf8' });
  const denied = run(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git branch -D feat' } } }));
  assert.equal(denied.status, 0, denied.stderr);
  const body = JSON.parse(denied.stdout);
  assert.equal(body.decision, 'deny');
  assert.match(body.reason, /branch guard/);
  // Nested multiword expansion inside quoted config value must also be denied at the hook boundary.
  const deniedNested = run(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'set -- user worktree prune; git -c user.name="${unsetvar:-$@}"' } } }));
  assert.equal(deniedNested.status, 0, deniedNested.stderr);
  assert.equal(JSON.parse(deniedNested.stdout).decision, 'deny');
  // Terminal input channel (`manage_task` send_input) is denied fail-closed because chunks can be split; non-input actions pass through.
  const deniedInput = run(JSON.stringify({ toolCall: { name: 'manage_task', args: { Action: 'send_input', Input: 'git status\n' } } }));
  assert.equal(deniedInput.status, 0, deniedInput.stderr);
  assert.equal(JSON.parse(deniedInput.stdout).decision, 'deny');
  const okStatus = run(JSON.stringify({ toolCall: { name: 'manage_task', args: { Action: 'status', TaskId: 't1' } } }));
  assert.equal(okStatus.status, 0, okStatus.stderr);
  assert.deepEqual(JSON.parse(okStatus.stdout), { decision: 'allow' });
  const ok = run(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }));
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { decision: 'allow' });
  const nonCmd = run(JSON.stringify({ toolCall: { name: 'read_file', args: { Path: '/tmp/x' } } }));
  assert.equal(nonCmd.status, 0, nonCmd.stderr);
  assert.deepEqual(JSON.parse(nonCmd.stdout), { decision: 'allow' });
  // Missing or mistyped command on run_command, missing Input on send_input, or missing toolCall must fail closed.
  for (const payload of [
    '{not json',
    JSON.stringify({}),
    JSON.stringify({ toolCall: { name: 'run_command', args: {} } }),
    JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 123 } } }),
    JSON.stringify({ toolCall: { name: 'manage_task', args: { Action: 'send_input' } } }),
  ]) {
    const res = run(payload);
    assert.equal(res.status, 0, payload);
    assert.equal(JSON.parse(res.stdout).decision, 'deny', payload);
  }
  // A broken guard.cjs or missing agy-hook.cjs fails closed with a valid deny JSON at exit 0 via AGY_GUARD_COMMAND.
  const project = tmpDir('agy-failclosed');
  fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(project, '.agent-brain/guard'), { recursive: true });
  fs.copyFileSync(hook, path.join(project, '.agent-brain/guard/agy-hook.cjs'));
  fs.writeFileSync(path.join(project, '.agent-brain/guard/guard.cjs'), 'throw new Error("broken")');
  const brokenMod = spawnSync('sh', ['-c', AGY_GUARD_COMMAND], { cwd: path.join(project, '.agents'), input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }), encoding: 'utf8' });
  assert.equal(brokenMod.status, 0);
  assert.equal(JSON.parse(brokenMod.stdout).decision, 'deny');
  fs.unlinkSync(path.join(project, '.agent-brain/guard/agy-hook.cjs'));
  const missingHook = spawnSync('sh', ['-c', AGY_GUARD_COMMAND], { cwd: path.join(project, '.agents'), input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }), encoding: 'utf8' });
  assert.equal(missingHook.status, 0);
  assert.equal(JSON.parse(missingHook.stdout).decision, 'deny');
});

test('PATH shims (FAC-49) resolve across multiple installs without recursion, enforce env config, and unwrap by marker', () => {
  assert.match(checkArgv('git', ['branch', '-D', 'feat']), /branch guard/);
  assert.match(checkArgv('git', ['worktree', 'remove', 'wt']), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'alias.nuke=branch -D'" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'core.fsmonitor=/tmp/evil'" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'filter.x.process=/tmp/evil'" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "unquoted=bad" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'color.ui=auto" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'credential.helper=mycustomhelper'" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'credential.helper=!sh /tmp/evil'" }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'include.path', GIT_CONFIG_VALUE_0: '/tmp/evil' }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'includeIf.gitdir:/tmp/.path', GIT_CONFIG_VALUE_0: '/tmp/evil' }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: '/tmp/evil' }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'filter.x.process', GIT_CONFIG_VALUE_0: '/tmp/evil' }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'mycustomhelper' }), /branch guard/);
  assert.match(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!sh /tmp/evil' }), /branch guard/);
  assert.equal(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'color.ui=auto'" }), null);
  assert.equal(checkArgv('git', ['status'], { GIT_CONFIG_PARAMETERS: "'color.ui'='auto'" }), null);
  assert.equal(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: 'Authorization: Bearer x' }), null);
  assert.equal(checkArgv('git', ['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential' }), null);
  assert.match(checkArgv('gh', ['pr', 'merge', '1', '--delete-branch']), /branch guard/);
  assert.match(checkArgv('gh', ['pr', 'merge', '1', '-d=true']), /branch guard/);
  assert.match(checkArgv('gh', ['pr', 'merge', '1', '-sd=true']), /branch guard/);
  assert.equal(checkArgv('gh', ['pr', 'merge', '1', '-d=false']), null);
  assert.equal(checkArgv('gh', ['pr', 'merge', '1', '--merge']), null);

  // Two distinct shim installations ahead of a harmless stand-in: stand-in runs exactly once (no recursion).
  const installA = tmpDir('shim-a');
  const installB = tmpDir('shim-b');
  for (const dst of [installA, installB]) {
    fs.cpSync(path.join(ROOT, 'runtime/guard'), path.join(dst, 'guard'), { recursive: true });
    fs.chmodSync(path.join(dst, 'guard/bin/git'), 0o755);
  }
  const fakeBin = tmpDir('fake-real');
  const countFile = path.join(fakeBin, 'calls.log');
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/sh\necho called >> ${JSON.stringify(countFile)}\n`, { mode: 0o755 });
  const twoShimsPath = [path.join(installA, 'guard/bin'), path.join(installB, 'guard/bin'), fakeBin, process.env.PATH].join(path.delimiter);
  const twoRes = spawnSync(path.join(installA, 'guard/bin/git'), ['status'], { encoding: 'utf8', env: { ...process.env, PATH: twoShimsPath } });
  assert.equal(twoRes.status, 0, twoRes.stderr);
  assert.deepEqual(fs.readFileSync(countFile, 'utf8').trim().split('\n'), ['called'], 'real stand-in runs exactly once across two shim installs');

  // Cleanup unwrappedEnv strips a differently named symlink to a shim dir, keeps an unrelated `guard/bin`, and never blocks on a FIFO.
  const { unwrappedEnv } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  const linkedShim = path.join(tmpDir('linked-shim'), 'custom-shims');
  fs.symlinkSync(path.join(installA, 'guard/bin'), linkedShim);
  const unrelatedGuardBin = path.join(tmpDir('unrelated'), 'guard', 'bin');
  fs.mkdirSync(unrelatedGuardBin, { recursive: true });
  fs.writeFileSync(path.join(unrelatedGuardBin, 'git'), '#!/bin/sh\necho custom\n', { mode: 0o755 });
  const fifoDir = tmpDir('fifo-dir');
  assert.equal(spawnSync('mkfifo', [path.join(fifoDir, 'git')]).status, 0);
  const stripped = unwrappedEnv({ PATH: [linkedShim, fifoDir, unrelatedGuardBin, '/usr/bin'].join(path.delimiter) }).PATH.split(path.delimiter);
  assert.deepEqual(stripped, [fifoDir, unrelatedGuardBin, '/usr/bin']);

  const binDir = path.join(ROOT, 'runtime/guard/bin');
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  // Real git repo: blocked delete leaves the branch intact; safe commands resolve the real git binary cleanly.
  const repo = tmpDir('shim-repo');
  const runGit = (args, extraEnv = {}) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...env, ...extraEnv } });
  assert.equal(runGit(['init', '-b', 'main']).status, 0);
  assert.equal(runGit(['config', 'user.email', 'test@example.com']).status, 0);
  assert.equal(runGit(['config', 'user.name', 'Test']).status, 0);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
  assert.equal(runGit(['add', 'a.txt']).status, 0);
  assert.equal(runGit(['commit', '-m', 'init']).status, 0);
  assert.equal(runGit(['checkout', '-b', 'feat-keep']).status, 0);
  assert.equal(runGit(['checkout', 'main']).status, 0);
  const blocked = runGit(['branch', '-D', 'feat-keep']);
  assert.equal(blocked.status, 126);
  assert.match(blocked.stderr, /branch guard/);
  assert.equal(runGit(['rev-parse', '--verify', 'refs/heads/feat-keep']).status, 0, 'blocked delete must keep the branch');
  const blockedInclude = runGit(['status'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'include.path', GIT_CONFIG_VALUE_0: '/tmp/evil' });
  assert.equal(blockedInclude.status, 126);
  const blockedGh = spawnSync('gh', ['pr', 'merge', '999', '-d=true'], { encoding: 'utf8', env });
  assert.equal(blockedGh.status, 126);
  assert.match(blockedGh.stderr, /branch guard/);
  assert.equal(runGit(['status', '--short']).status, 0);
});

const createArgs = ['pr', 'create', '--repo', 'github.com/Owner/Repo', '--head', 'topic', '--base', 'main', '--title', 'code PR', '--body-file', '-'];

test('W12 create matcher allows only explicit, noninteractive same-repo candidates', () => {
  const { createScope } = require('../runtime/guard/exec-guard.cjs');
  const saved = process.env.GH_PROMPT_DISABLED;
  process.env.GH_PROMPT_DISABLED = '1';
  try {
    assert.deepEqual(createScope(createArgs), ['Owner/Repo', 'topic']);
    assert.deepEqual(createScope(['pr', 'create', '-R=github.com/Owner/Repo', '-H=topic', '-t', '--web', '-b', '']), ['Owner/Repo', 'topic']);
    for (const args of [
      ['pr', 'new', ...createArgs.slice(2)], ['api', 'repos/Owner/Repo/pulls'], ['pr', 'view'],
      ['pr', 'create', ...createArgs.slice(4)], [...createArgs.slice(0, 4), ...createArgs.slice(6)],
      createArgs.map(x => x === 'topic' ? 'fork:topic' : x), createArgs.map(x => x === 'topic' ? 'topic-artifacts' : x),
      createArgs.map(x => x === 'github.com/Owner/Repo' ? 'Owner/Repo' : x),
      createArgs.map(x => x === 'github.com/Owner/Repo' ? 'enterprise.test/Owner/Repo' : x),
      ...['--dry-run', '--web', '-w', '--editor', '-e', '--help', '--', '--repo=github.com/another/repo'].map(x => [...createArgs, x]),
    ]) assert.equal(createScope(args), null, args.join(' '));
  } finally {
    if (saved === undefined) delete process.env.GH_PROMPT_DISABLED;
    else process.env.GH_PROMPT_DISABLED = saved;
  }
});

function prFixture() {
  const root = fs.realpathSync(tmpDir('pr-repo'));
  const guard = path.join(root, '.agent-brain/guard');
  fs.cpSync(path.join(ROOT, 'runtime/guard'), guard, { recursive: true });
  const fakeBin = tmpDir('pr-bin');
  fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/bin/sh
if [ "$W12_GH_SIGNAL" ]; then kill -TERM $$; fi
printf 'https://github.com/Owner/Repo/pull/1\\n'
IFS= read -r line
printf 'gh stderr: %s\\n' "$line" >&2
exit "\${W12_GH_STATUS:-0}"
`, { mode: 0o755 });
  const env = { ...process.env, HOME: tmpDir('pr-home'), GIT_CONFIG_NOSYSTEM: '1', GH_PROMPT_DISABLED: '1',
    PATH: [path.join(guard, 'bin'), fakeBin, process.env.PATH].join(path.delimiter) };
  const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', timeout: 5000, ...opts });
  const git = (...args) => {
    const res = run('git', args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', 'git@github.com:Owner/Repo.git');
  writeJson(path.join(root, 'models.json'), { 'artifact-sync': { harness: 'pi' }, artifacts: [{ path: 'NOTES.md', sources: ['src/**'] }] });
  git('add', 'models.json');
  git('commit', '-m', 'base');
  git('switch', '-c', 'topic');
  git('commit', '--allow-empty', '-m', 'head');
  git('update-ref', 'refs/remotes/origin/topic', 'HEAD');
  const hook = path.join(root, '.agents/skills/documentation/scripts/artifact-sync.js');
  const state = path.join(root, '.git/agent-brain/artifact-sync');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  return { root, guard, env, run, git, hook, state };
}

async function waitFor(file, count = 1) {
  for (let i = 0; i < 250; i++) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim().split('\n').length >= count) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out waiting for ${count} record(s) in ${file}`);
}

test('W12 dispatch binds the hook to the shim checkout, origin, and published current branch', () => {
  const { root, guard, run, git, hook } = prFixture();
  const published = git('rev-parse', 'HEAD');
  const scope = (repo = 'owner/repo', head = 'topic', cwd = root, pin = published) => {
    const src = `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(guard, 'exec-guard.cjs'))}).createdPRHook(...process.argv.slice(1)) || null))`;
    const res = run(process.execPath, ['-e', src, repo, head, ...(pin ? [pin] : [])], { cwd });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  assert.equal(scope(), null, 'missing hook');
  fs.symlinkSync(path.join(ROOT, 'skills/documentation/scripts/artifact-sync.js'), hook);
  assert.equal(scope(), null, 'symlinked hook');
  fs.unlinkSync(hook);
  fs.writeFileSync(hook, '// fixture');
  assert.deepEqual(scope('owner/repo', 'topic', path.dirname(hook)), { root, hook, published }, 'subdirectory in the same checkout');
  assert.equal(scope('owner/repo', 'topic', root, null), null, 'no pinned SHA');
  assert.equal(scope('owner/repo', 'topic', root, git('rev-parse', 'main')), null, 'a different pinned SHA');
  assert.equal(scope('other/repo'), null, 'other repository');
  assert.equal(scope('owner/repo', 'main'), null, 'other branch');
  assert.equal(scope('owner/repo', 'topic', ROOT), null, 'different checkout');
  git('remote', 'set-url', '--push', 'origin', 'https://github.com/Other/Repo.git');
  assert.equal(scope(), null, 'different push repository');
  git('remote', 'set-url', '--push', 'origin', 'https://github.com/Owner/Repo.git');
  git('switch', '--detach');
  assert.equal(scope(), null, 'detached head');
  git('switch', 'topic');
  git('commit', '--allow-empty', '-m', 'local-only');
  assert.equal(scope(), null, 'local and published tips differ');
});

test('W12 fires after successful gh create without waiting, preserves gh status/stdio, and reuses W12 deduplication', async () => {
  const { root, env, run, hook, state, git } = prFixture();
  const started = path.join(root, 'hook-started');
  const release = path.join(root, 'release-hook');
  const finished = path.join(root, 'hook-finished');
  const realHook = path.join(ROOT, 'skills/documentation/scripts/artifact-sync.js');
  fs.writeFileSync(hook, `
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['hook', '--cwd', ${JSON.stringify(root)}, '--expect-repo', 'Owner/Repo', '--expect-branch', 'topic', '--expect-head', ${JSON.stringify(git('rev-parse', 'HEAD'))}]);
fs.appendFileSync(${JSON.stringify(started)}, 'started\\n');
const fallback = setTimeout(() => process.exit(99), 10000);
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(release)})) return;
  clearInterval(timer);
  clearTimeout(fallback);
  const result = require(${JSON.stringify(realHook)}).hook(process.argv[4]);
  fs.appendFileSync(${JSON.stringify(finished)}, result + '\\n');
  console.error('must not leak into gh output');
  process.exitCode = 99;
}, 20);
`);
  const call = extra => run('gh', createArgs, { input: 'from stdin\n', env: { ...env, ...extra } });
  assert.equal(call({ W12_GH_STATUS: '23' }).status, 23);
  assert.equal(call({ W12_GH_SIGNAL: '1' }).signal, 'SIGTERM');
  assert.equal(call({ BRAIN_ARTIFACT_SYNC: '1' }).status, 0);
  const success = call();
  assert.equal(success.status, 0, success.error?.message || success.stderr);
  assert.equal(success.stdout, 'https://github.com/Owner/Repo/pull/1\n');
  assert.equal(success.stderr, 'gh stderr: from stdin\n');
  await waitFor(started, 1);
  assert.equal(fs.existsSync(finished), false, 'gh returns before a blocked hook finishes');
  fs.writeFileSync(release, 'go');
  await waitFor(finished, 1);
  const stateFile = path.join(state, fs.readdirSync(state).find(f => f.endsWith('.json')));
  const first = fs.statSync(stateFile).mtimeMs;
  assert.equal(call().status, 0);
  await waitFor(finished, 2);
  assert.deepEqual(fs.readFileSync(started, 'utf8').trim().split('\n'), ['started', 'started']);
  assert.match(fs.readFileSync(finished, 'utf8'), /^no artifact is due\n[0-9a-f]+ already synced or attempted\n$/);
  assert.equal(fs.statSync(stateFile).mtimeMs, first, 'second notification does not rewrite sync state for the same tip');
});

test('a successful gh create at A does not dispatch W12 after the checkout and tracking ref advance to B', async () => {
  const { root, env, run, git, hook } = prFixture();
  const a = git('rev-parse', 'HEAD');
  const b = git('commit-tree', 'HEAD^{tree}', '-p', a, '-m', 'later pushed tip');
  const trace = path.join(root, 'handoff-trace');
  const preload = path.join(root, 'advance-before-helper.cjs');
  fs.writeFileSync(hook, '// The preload records any attempt to dispatch this hook.');
  fs.writeFileSync(preload, `
if (process.argv[2] === 'w12-pr-created') {
  const fs = require('node:fs');
  const cp = require('node:child_process');
  const record = line => fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n');
  process.once('exit', () => record('helper exited'));
  // The real shim has returned from gh but has not yet made its first helper lookup.
  for (const ref of ['refs/heads/topic', 'refs/remotes/origin/topic']) {
    cp.execFileSync('git', ['update-ref', ref, ${JSON.stringify(b)}, ${JSON.stringify(a)}]);
  }
  record('advanced to B');
  const spawn = cp.spawn;
  cp.spawn = (cmd, args, options) => {
    record('dispatched ' + args.at(-1));
    return spawn(cmd, args, options);
  };
}
`);
  const nodeOptions = [env.NODE_OPTIONS, `--require=${JSON.stringify(preload)}`].filter(Boolean).join(' ');
  const result = run('gh', createArgs, { input: 'body\n', env: { ...env, NODE_OPTIONS: nodeOptions } });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  await waitFor(trace, 2);
  assert.equal(git('rev-parse', 'HEAD', 'refs/remotes/origin/topic'), `${b}\n${b}`);
  assert.equal(fs.readFileSync(trace, 'utf8'), 'advanced to B\nhelper exited\n');
});

test('unsafe or invalid settings are refused', () => {
  const cases = [
    ['.claude/settings.json', '{not json'],
    ['.claude/settings.json', '[]'],
    ['.claude/settings.json', JSON.stringify({ hooks: [] })],
    ['.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: {} } })],
    ['.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash' }] } })],
    ['.pi/settings.json', JSON.stringify({ extensions: 'x' })],
  ];
  for (const [rel, text] of cases) {
    const target = tmpDir('bad');
    fs.mkdirSync(path.join(target, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(target, rel), text);
    assert.throws(() => checkGuardSettings(target), undefined, `${rel}: ${text}`);
  }
  const linked = tmpDir('link');
  fs.mkdirSync(path.join(linked, '.claude'));
  fs.writeFileSync(path.join(linked, 'real.json'), '{}');
  fs.symlinkSync(path.join(linked, 'real.json'), path.join(linked, '.claude/settings.json'));
  assert.throws(() => checkGuardSettings(linked), /Unsafe/);
  const linkedDir = tmpDir('linkdir');
  fs.mkdirSync(path.join(linkedDir, 'elsewhere'));
  fs.symlinkSync(path.join(linkedDir, 'elsewhere'), path.join(linkedDir, '.pi'));
  assert.throws(() => checkGuardSettings(linkedDir), /Unsafe/);
});

function pull(target, extra = []) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts/agent-brain.js'), 'pull', '--target', target, ...extra], { encoding: 'utf8', env: { ...process.env, HOME: tmpDir('home') } });
}

test('agent-brain pull ships the guard and registers it in both harnesses, keeping existing settings', () => {
  const target = tmpDir('pull');
  writeJson(path.join(target, '.claude/settings.json'), { permissions: { allow: ['Bash(ls:*)'] }, hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node mine.js' }] }] } });
  writeJson(path.join(target, '.pi/settings.json'), { extensions: ['mine.ts'] });
  // A settings file keeps its mode, whatever the umask.
  for (const rel of ['.claude/settings.json', '.pi/settings.json']) fs.chmodSync(path.join(target, rel), 0o664);
  const umask = process.umask(0o022);
  const res = pull(target);
  process.umask(umask);
  for (const rel of ['.claude/settings.json', '.pi/settings.json']) assert.equal(fs.statSync(path.join(target, rel)).mode & 0o777, 0o664, rel);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Branch guard: registered/);
  for (const f of ['guard.cjs', 'claude-hook.cjs', 'pi.cjs', 'agy-hook.cjs', 'exec-guard.cjs', 'bin/git', 'bin/gh']) assert.deepEqual(fs.readFileSync(path.join(target, '.agent-brain/guard', f)), fs.readFileSync(path.join(ROOT, 'runtime/guard', f)));
  // The Antigravity hook command, run from .agents/ the way Antigravity runs it, refuses from the installed copy.
  const agyHooks = readJson(path.join(target, '.agents/hooks.json'));
  assert.equal(agyHooks[AGY_HOOK_NAME].PreToolUse[0].matcher, AGY_GUARD_MATCHER);
  assert.equal(agyHooks[AGY_HOOK_NAME].PreToolUse[0].hooks[0].command, AGY_GUARD_COMMAND);
  assert.ok(agyHooks['agent-brain-artifact-sync'].Stop.length === 1, 'artifact sync Stop hook coexists in .agents/hooks.json');
  const agyRun = spawnSync('sh', ['-c', AGY_GUARD_COMMAND], { cwd: path.join(target, '.agents'), input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git branch -D x' } } }), encoding: 'utf8' });
  assert.equal(agyRun.status, 0, agyRun.stderr);
  assert.equal(JSON.parse(agyRun.stdout).decision, 'deny');
  // The installed PATH shim is executable and blocks guarded git commands.
  const shimRun = spawnSync(path.join(target, '.agent-brain/guard/bin/git'), ['worktree', 'prune'], { encoding: 'utf8' });
  assert.equal(shimRun.status, 126);
  assert.match(shimRun.stderr, /branch guard/);
  const claude = readJson(path.join(target, '.claude/settings.json'));
  assert.deepEqual(claude.permissions, { allow: ['Bash(ls:*)'] });
  assert.deepEqual(claude.hooks.PreToolUse.map(e => e.matcher), ['Edit', CLAUDE_GUARD_MATCHER]);
  // The pull also registers the artifact sync (documentation W12); the project's own entry stays first and the guard is there once.
  const extensions = readJson(path.join(target, '.pi/settings.json')).extensions;
  assert.equal(extensions[0], 'mine.ts');
  assert.deepEqual(extensions.filter(e => e === PI_GUARD_EXTENSION), [PI_GUARD_EXTENSION]);
  // The registered command, run the way Claude runs it, refuses from the installed copy.
  const run = spawnSync('sh', ['-c', CLAUDE_GUARD_COMMAND], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git branch -D x' } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: target } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision, 'deny');
  // The Pi entry resolves, relative to .pi/, to the installed extension.
  assert.ok(fs.existsSync(path.resolve(target, '.pi', PI_GUARD_EXTENSION)));
  const before = fs.statSync(path.join(target, '.claude/settings.json')).mtimeMs;
  const again = pull(target);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already registered/);
  assert.equal(fs.statSync(path.join(target, '.claude/settings.json')).mtimeMs, before);
});

test('a new settings file gets the mode the umask allows', () => {
  const file = path.join(tmpDir('newmode'), '.pi/settings.json');
  const umask = process.umask(0o077);
  require('./lib/native-settings').atomicJSON(file, { extensions: [] });
  process.umask(umask);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('pull refuses invalid settings before writing any brain file, and dry-run writes nothing', () => {
  const target = tmpDir('refuse');
  fs.mkdirSync(path.join(target, '.claude'));
  fs.writeFileSync(path.join(target, '.claude/settings.json'), '{oops');
  const res = pull(target);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /valid JSON/);
  assert.deepEqual(fs.readdirSync(target), ['.claude']);
  const dry = tmpDir('dry');
  const out = pull(dry, ['--dry-run']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /would register the branch guard/);
  assert.deepEqual(fs.readdirSync(dry), []);
});

test('this repository registers the guard from its source', () => {
  const claude = readJson(path.join(ROOT, '.claude/settings.json'));
  const entry = claude.hooks.PreToolUse.find(e => e.matcher === CLAUDE_GUARD_MATCHER);
  assert.ok(entry, 'PreToolUse guard entry');
  assert.deepEqual(entry.hooks, [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/runtime/guard/claude-hook.cjs" || exit 2', timeout: 10 }]);
  const run = spawnSync('sh', ['-c', entry.hooks[0].command], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git worktree prune' } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT } });
  assert.equal(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const pi = readJson(path.join(ROOT, '.pi/settings.json'));
  assert.ok(pi.extensions.includes('../runtime/guard/pi.cjs'));
  assert.ok(fs.existsSync(path.resolve(ROOT, '.pi', '../runtime/guard/pi.cjs')));
  const agy = readJson(path.join(ROOT, '.agents/hooks.json'));
  const agyEntry = agy[AGY_HOOK_NAME].PreToolUse.find(e => e.matcher === AGY_GUARD_MATCHER);
  assert.ok(agyEntry, 'Antigravity PreToolUse guard entry');
  assert.equal(agyEntry.hooks.length, 1);
  assert.match(agyEntry.hooks[0].command, /^node \.\.\/runtime\/guard\/agy-hook\.cjs \|\| printf /);
  const agyRun = spawnSync('sh', ['-c', agyEntry.hooks[0].command], { cwd: path.join(ROOT, '.agents'), input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git worktree prune' } } }), encoding: 'utf8' });
  assert.equal(agyRun.status, 0, agyRun.stderr);
  assert.equal(JSON.parse(agyRun.stdout).decision, 'deny');
  const agyMissingCmd = spawnSync('sh', ['-c', agyEntry.hooks[0].command], { cwd: path.join(ROOT, '.agents'), input: JSON.stringify({ toolCall: { name: 'run_command', args: {} } }), encoding: 'utf8' });
  assert.equal(agyMissingCmd.status, 0, agyMissingCmd.stderr);
  assert.equal(JSON.parse(agyMissingCmd.stdout).decision, 'deny');
});
