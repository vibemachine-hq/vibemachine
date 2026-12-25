/**
 * What git credential helpers print (VM-2400). `printf '%s'`, never `echo`: /bin/sh of Debian and Ubuntu (dash) turns
 * `\a`, `\n`, `\\` … in echo's arguments into other characters, so a login like `CORP\alice` arrived changed.
 */

/** The shell command that answers git's `get`; both arguments are shell words as written in the script (`$VAR`). */
export function printGitCredential(username: string, password: string): string {
  return `printf 'username=%s\\npassword=%s\\n' "${username}" "${password}"`;
}

/** Inline `credential.helper` value that answers `get` from two env variables (nothing on argv or disk). */
export function envCredentialHelper(userVar: string, passwordVar: string): string {
  return `!f() { test "$1" = get || exit 0; ${printGitCredential(`$${userVar}`, `$${passwordVar}`)}; }; f`;
}
