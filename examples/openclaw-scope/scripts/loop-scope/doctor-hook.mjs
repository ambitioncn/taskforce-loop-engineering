// Local diagnostics only. Preserve explicit id validation and subsystem rules.
import {installation} from './installation.mjs';
import {adaptCore} from './adapter.mjs';
const anchor='entry.isDirectory() && runtimeQueueDir(entry.name, dir)';
adaptCore(installation(),{edits:[[anchor,"!entry.name.startsWith('.') && "+anchor]]});
