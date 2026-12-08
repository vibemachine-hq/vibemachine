// The one-line Docker node install (task VM-1333). Zod-free: part of `@vibem/shared/light` for the CLI.

/** The one-line installer (task VM-1332), always from the default branch; `--version` pins the release. */
export const INSTALL_SCRIPT_URL = 'https://raw.githubusercontent.com/vibemachine-hq/vibemachine/main/install.sh';

/**
 * The one line that installs a Docker node of the master's release and joins it (task VM-1333): install.sh in the
 * node role pulls `ghcr.io/vibemachine-hq/vibemachine:<release_tag>` and its run image, then joins with the token.
 */
export function nodeInstallCommand(input: {
  release_tag: string;
  master: string;
  token: string;
  ca_fingerprint: string | null;
}): string {
  return (
    `curl -fsSL ${INSTALL_SCRIPT_URL} | sh -s -- --role node --version ${input.release_tag} ` +
    `--master ${input.master} --token ${input.token}` +
    (input.ca_fingerprint ? ` --ca-sha256 ${input.ca_fingerprint}` : '')
  );
}
