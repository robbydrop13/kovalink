// Sessions endormies par `sleeper` (claude-config/bin/sleeper) : leur `claude` est arrete
// pour rendre la memoire, leur pane Kova attend sous `sleeper hold <nom>`. Comme pour `team`,
// le daemon ne lit pas le registre lui meme : il passe par le CLI, avec un argv, jamais un shell.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from './routines.js';

const LIST_TIMEOUT_MS = 10_000;
/** `sleeper wake` attend que la session soit vivante et au repos : borne a `WAKE_WAIT_S`, plus la marge. */
export const WAKE_WAIT_S = 120;
const WAKE_TIMEOUT_MS = (WAKE_WAIT_S + 30) * 1000;
const MAX_BUFFER = 4 * 1024 * 1024;

/** Chemin du CLI, surchargeable par `KOVALINK_SLEEPER` (tests, install custom). */
export function sleeperPath(): string {
  return process.env['KOVALINK_SLEEPER'] ?? join(homedir(), 'AI directory', 'claude-config', 'bin', 'sleeper');
}

export const execSleeper: Exec = (argv) => {
  const isWake = argv[0] === 'wake';
  return new Promise((resolve) => {
    execFile(
      sleeperPath(),
      argv,
      { timeout: isWake ? WAKE_TIMEOUT_MS : LIST_TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const e = err as (Error & { code?: unknown }) | null;
        const code = e === null ? 0 : typeof e.code === 'number' ? e.code : 1;
        resolve({ code, stdout: stdout ?? '', stderr: stderr || (e?.message ?? '') });
      },
    );
  });
};

/** `sleeper list --json` : objet nom -> entree. Seules les entrees `asleep` comptent. */
export function parseSleeping(stdout: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const out: string[] = [];
  for (const [name, e] of Object.entries(data as Record<string, unknown>)) {
    const status = e && typeof e === 'object' ? (e as Record<string, unknown>)['status'] : undefined;
    if (status === 'asleep' && name.trim() !== '') out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export async function listSleeping(exec: Exec = execSleeper): Promise<string[]> {
  const r = await exec(['list', '--json']);
  return r.code === 0 ? parseSleeping(r.stdout) : [];
}

/**
 * Reveille `name` et attend qu'elle soit vivante. `awake` ou `not-asleep` (reveillee entre temps
 * par le focus de Robin) : vrai ; l'appelant relit les panes pour s'en assurer.
 */
export async function wakeSleeping(name: string, exec: Exec = execSleeper): Promise<boolean> {
  const r = await exec(['wake', name, '--why', 'slack', '--wait', String(WAKE_WAIT_S)]);
  return r.code === 0;
}
