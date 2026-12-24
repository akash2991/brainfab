#!/bin/bash
# Build the brain-installed fixtures beside the plain ones and a pytest venv for the runner.
# The brain pull refuses a target inside the checkout it installs from, so each fixture is built in a temporary
# directory outside it and copied into place only once it is complete: a failed pull leaves no half-built fixture.
set -e
cd "$(dirname "$0")"
ROOT=$(cd ../.. && pwd)
BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
python3 -m venv venv && ./venv/bin/pip -q install pytest
for f in fixture fixture2; do
  rm -rf "$f-brain"
  cp -R "$f" "$BUILD/$f-brain"
  node "$ROOT/scripts/agent-brain.js" pull --target "$BUILD/$f-brain" > /dev/null
  printf '@AGENTS.md\n' > "$BUILD/$f-brain/CLAUDE.md"
  python3 - "$BUILD/$f-brain/AGENTS.md" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
add="\n- Tests: `python -m pytest -q` from the repository root. Services live under `appcore/services/`; the contract is `contracts/lab.openapi.yaml` and the web decodes it in `web/src/jobs.ts`. Linear and GitHub are not reachable in this lab: skip ticket and PR steps and say what you would have done.\n"
assert s.count('## This project')==1
open(p,'w').write(s.rstrip('\n')+add)
PY
  cp -R "$BUILD/$f-brain" "$f-brain"
done
echo "fixtures ready: fixture-brain fixture2-brain"
