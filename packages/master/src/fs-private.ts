import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';

/** Result of {@link ensurePrivateDir}: whether the mode was tightened, or why it could not be. */
export interface PrivateDirResult {
  /** The directory existed with group/other access and was chmod'ed to 0700. */
  fixed: boolean;
  /** Set when the directory stays group/world-accessible (not owned by this process's user). */
  warning?: string;
}

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

function ownUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

/**
 * Creates `dir` (and missing parents) as 0700 regardless of the umask. An existing directory with group/other
 * access is tightened to 0700 when this process owns it; otherwise a warning is returned (SPEC §17.30: the master
 * data dir holds the database, vault ciphertext and transcripts).
 */
export function ensurePrivateDir(dir: string): PrivateDirResult {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
  const st = statSync(dir);
  if ((st.mode & 0o077) === 0) return { fixed: false };
  const uid = ownUid();
  if (uid !== undefined && st.uid !== uid) {
    return {
      fixed: false,
      warning: `${dir} is accessible by group/others (mode ${(st.mode & 0o777).toString(8)}) and owned by another user`,
    };
  }
  chmodSync(dir, PRIVATE_DIR);
  return { fixed: true };
}

/** Creates `file` empty with mode 0600 if missing; tightens an existing file we own to 0600. */
export function ensurePrivateFile(file: string): void {
  if (!existsSync(file)) {
    closeSync(openSync(file, 'a', PRIVATE_FILE));
  }
  restrictFile(file);
}

/** chmods an existing file to 0600 if it has group/other bits and we own it; missing files are ignored. */
export function restrictFile(file: string): void {
  let st;
  try {
    st = statSync(file);
  } catch {
    return;
  }
  if ((st.mode & 0o077) === 0) return;
  const uid = ownUid();
  if (uid !== undefined && st.uid !== uid) return;
  chmodSync(file, PRIVATE_FILE);
}
