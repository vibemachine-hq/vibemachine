/** A shell command on a line of its own, in monospace, with a Copy button (VM-2820, VM-2962). */
import { Check, Copy } from 'lucide-react';
import { Button } from '../pages/controls.js';
import { useCopied } from './clipboard.js';

export function CommandLine({ command }: { command: string }) {
  const [copied, copy] = useCopied();
  return (
    <div className="flex max-w-full min-w-0 items-center gap-1.5">
      <code className="min-w-0 rounded-sm bg-s2 px-1.5 py-0.5 font-mono text-[12px] text-tx2 [overflow-wrap:anywhere]">
        {command}
      </code>
      <Button square label={copied ? 'Copied' : `Copy ${command}`} onClick={() => copy(command)}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </Button>
    </div>
  );
}
