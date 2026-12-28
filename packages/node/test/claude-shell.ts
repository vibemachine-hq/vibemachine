/**
 * The argument Claude Code gives `bash -c` for a Bash call, as seen in a run (VM-3090): about 2000 characters of shell
 * setup, then the command, single-quoted, in an `eval`. The setup is shortened to its shape and padded to that length.
 */
export function claudeShellScript(command: string): string {
  const quoted = `'${command.replaceAll("'", `'"'"'`)}'`;
  const setup =
    "source /tmp/no-such-snapshot.sh 2>/dev/null || true && { \\builtin unalias -- 'which'; } >/dev/null 2>&1 || true && " +
    `{ 'eval' 'case "x" in y) ${'__cc_lib_rest="${__cc_lib_rest#x}"; '.repeat(50)};; esac' 2>/dev/null || :; }`;
  return `${setup} && eval ${quoted} && pwd -P >| /dev/null`;
}
