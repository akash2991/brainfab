#!/usr/bin/env node
'use strict';

// Migration code (FAC-102): `agent-brain` was this command's name before 7.0.0. It still runs brainfab, with a
// warning, through 7.x and is removed in a major release after 7.x.
process.stderr.write('agent-brain is now brainfab: run `brainfab` instead; this alias is removed in a major release after 7.x\n');
require('./brainfab.js');
