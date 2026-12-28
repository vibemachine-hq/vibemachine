/** A command to copy. */
import { Check, Copy } from 'lucide-react';
import { useId } from 'react';
import { useCopied } from './clipboard.js';

/**
 * A command in a code block with a Copy button (also the inbox's owner-only values, task VM-437). `wrap="words"` breaks
 * lines at spaces only (a shell command a person reads, VM-622); the default breaks anywhere (long URLs and tokens).
 */
export function CommandBlock({
  text,
  label,
  wrap = 'anywhere',
}: {
  text: string;
  label: string;
  /** `whole`: no break inside a word, not at its hyphens either (`--no-deps`), for commands that are typed off the screen. */
  wrap?: 'anywhere' | 'words' | 'whole';
}) {
  const [copied, copy] = useCopied();
  const id = useId();
  return (
    <div className="relative">
      <pre
        id={id}
        aria-label={label}
        className={`overflow-x-auto whitespace-pre-wrap ${wrap === 'anywhere' ? 'break-all' : 'break-words'} rounded-md border border-[#2A303A] bg-[#0B0D10] px-3 py-2.5 pr-12 font-mono text-[12px] leading-relaxed text-[#D7DBE0]`}
      >
        {wrap === 'whole'
          ? text.split(/(\s+)/).map((word, i) => (
              <span key={i} className={i % 2 ? undefined : 'whitespace-nowrap'}>
                {word}
              </span>
            ))
          : text}
      </pre>
      <button
        type="button"
        onClick={() => copy(text)}
        aria-label={copied ? 'Copied' : `Copy ${label}`}
        className="absolute right-1.5 top-1.5 inline-flex h-8 w-8 items-center justify-center rounded text-[#A9B1BD] hover:bg-[#1A1E24] hover:text-white max-md:h-11 max-md:w-11"
      >
        {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      </button>
    </div>
  );
}
