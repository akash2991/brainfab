#!/usr/bin/env node
'use strict';

// Migration code (FAC-102): `agent-brain` was this command's name before @@RENAME@@. It still runs brainfab, with a
// warning, through 5.x and is removed in 6.0.0.
process.stderr.write('agent-brain is now brainfab: run `brainfab` instead; this alias is removed in brainfab @@REMOVE@@\n');
require('./brainfab.js');
