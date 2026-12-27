import os from 'node:os';
import path from 'node:path';

/** Hermes Agent on the owner’s PC: %LOCALAPPDATA%\hermes\bin\hermes.exe, where its installer puts it (WP11b, 2026-11-04). */
export const defaultHermesBinary = (env: NodeJS.ProcessEnv = process.env) => path.join(env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'hermes', 'bin', 'hermes.exe');
