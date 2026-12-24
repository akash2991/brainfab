#!/bin/bash
# Build brainfab-installed fixtures beside the plain ones and a pytest venv for the runner.
# Brainfab pull refuses a target inside the checkout it installs from, so each fixture is built in a temporary
# directory outside it and copied into place only once it is complete: a failed pull leaves no half-built fixture.
set -e
cd "$(dirname "$0")"
ROOT=$(cd ../.. && pwd)
BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
python3 -m venv venv && ./venv/bin/pip -q install pytest
for f in fixture fixture2; do
  rm -rf "$f-brainfab"
  cp -R "$f" "$BUILD/$f-brainfab"
  node "$ROOT/scripts/brainfab.js" pull --target "$BUILD/$f-brainfab" > /dev/null
  printf '@AGENTS.md\n' > "$BUILD/$f-brainfab/CLAUDE.md"
  python3 - "$BUILD/$f-brainfab/AGENTS.md" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
add="\n- Tests: `python -m pytest -q` from the repository root. Services live under `appcore/services/`; the contract is `contracts/lab.openapi.yaml` and the web decodes it in `web/src/jobs.ts`. Linear and GitHub are not reachable in this lab: skip ticket and PR steps and say what you would have done.\n"
assert s.count('## This project')==1
open(p,'w').write(s.rstrip('\n')+add)
PY
  cp -R "$BUILD/$f-brainfab" "$f-brainfab"
done
echo "fixtures ready: fixture-brainfab fixture2-brainfab"
