/**
 * The repair commands where the web UI cannot help (VM-2880): a lost password on the sign-in card, `doctor` and the log
 * when the master does not answer. Static text for both install kinds: the sign-in page is public, so nothing here
 * comes from the master (no install kind, version, path or host name of this installation), and nothing calls it.
 * The commands are the ones of docs/OPERATIONS.md › Troubleshooting.
 */
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { CommandBlock } from '../pages/provisions/AddNodeDialog.js';

export const REPAIR = {
  resetPassword: {
    docker: 'docker exec -it vibem-master-1 vibem-master reset-password',
    standalone: 'sudo -u vibemachine vibem-master reset-password',
  },
  createToken: {
    docker: 'docker exec vibem-master-1 vibem-master token create',
    standalone: 'sudo -u vibemachine vibem-master token create',
  },
  log: {
    docker: 'docker logs --tail 100 vibem-master-1',
    standalone: 'sudo journalctl -u vibemachine-master -n 100',
  },
  doctor: {
    docker: 'docker compose -p vibem run --rm --no-deps master vibem-master doctor --fix',
    standalone: 'sudo -u vibemachine vibem-master doctor --fix',
  },
} as const;

function Fold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group mt-4 text-[13px]" data-fold={title}>
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-tx2 hover:text-tx max-md:min-h-11 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-tx3 transition-transform group-open:rotate-90"
        />
        {title}
      </summary>
      <div className="mt-2 flex flex-col gap-4 text-tx2">{children}</div>
    </details>
  );
}

function Commands({
  what,
  commands,
  children,
}: {
  what: string;
  commands: { docker: string; standalone: string };
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <p>{children}</p>
      <p className="text-[12px] text-tx3">Docker</p>
      <CommandBlock text={commands.docker} label={`${what} (Docker)`} wrap="whole" />
      <p className="text-[12px] text-tx3">Standalone</p>
      <CommandBlock text={commands.standalone} label={`${what} (standalone)`} wrap="whole" />
    </div>
  );
}

const Mono = ({ children }: { children: string }) => (
  <code className="font-mono text-[12px] break-words">{children}</code>
);

export function ForgotPasswordHelp() {
  return (
    <Fold title="Forgot the password?">
      <Commands what="Reset password" commands={REPAIR.resetPassword}>
        Set a new one on the master&apos;s machine: run the command, type the password and press Enter. It signs out
        every browser.
      </Commands>
      <Commands what="Create token" commands={REPAIR.createToken}>
        Or create an owner token for the CLI and the API, without signing in:
      </Commands>
      <p className="text-[12px] text-tx3">
        Standalone on a Mac without sudo: run <Mono>~/Library/VibeMachine-native/bin/vibem-master</Mono> as yourself.
      </p>
    </Fold>
  );
}

export function UnreachableHelp() {
  return (
    <Fold title="Repair it on the master's machine">
      <Commands what="Master log" commands={REPAIR.log}>
        Read the master&apos;s log:
      </Commands>
      <Commands what="Doctor" commands={REPAIR.doctor}>
        Check the disk, database, permissions and certificates. <Mono>--fix</Mono> also repairs the permissions of the
        data directory; leave it out to only check. With Docker, run it in the install directory (
        <Mono>/opt/vibemachine</Mono>, on a Mac <Mono>~/Library/VibeMachine</Mono>).
      </Commands>
      <p className="text-[12px] text-tx3">
        Standalone on a Mac: the log is <Mono>vibemachine-master.log</Mono> in the data directory&apos;s{' '}
        <Mono>logs</Mono> folder. Installed without sudo, run <Mono>~/Library/VibeMachine-native/bin/vibem-master</Mono>{' '}
        as yourself.
      </p>
    </Fold>
  );
}
