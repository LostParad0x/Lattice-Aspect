import os from 'node:os';
import path from 'node:path';

/** The Grok CLI on this PC: `~/.grok/bin/grok.exe` (its `agent.exe` is the same program; bare `agent` is not Cursor's). */
export const defaultGrokBinary = (home = os.homedir()) => path.join(home, '.grok', 'bin', 'grok.exe');
