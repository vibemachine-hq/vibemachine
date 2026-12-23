/**
 * VM-2222 (repo-transcript-torn-line): the master dies in the middle of a transcript append and leaves a torn last
 * line. The node sends the entry again (it was never acked), but append() writes it right behind the torn half without
 * a line break: both are one unreadable line, and the entry is missing from the transcript for good.
 * Expected: the comment in FileTranscriptStore.readAll(): "A torn last line (crash mid-append) is skipped; the node
 * replays it (it was never acked)".
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TranscriptEntry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileTranscriptStore } from '../../../../packages/master/src/transcripts/store.js';

const RUN = '01MAF5JJTAHP3BJGYW8P5QFDV9';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-hunt-torn-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (seq: number): TranscriptEntry => ({
  seq,
  at: `2026-12-22T10:00:0${seq}.000Z`,
  line: `line ${seq}`,
  events: [{ kind: 'text', text: `message ${seq}` }],
});

/** Entries 1 and 2 written, `torn` characters of entry 2 lost, then a new master takes 2 and 3 from the node. */
function replayAfterCrash(torn: number): number[] {
  new FileTranscriptStore(dir).append(RUN, [entry(1), entry(2)]);
  const file = join(dir, `${RUN}.jsonl`);
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.slice(0, text.length - torn));
  const store = new FileTranscriptStore(dir);
  const last = store.lastSeq(RUN);
  store.append(
    RUN,
    [entry(2), entry(3)].filter((e) => e.seq > last),
  );
  return store.read(RUN, 0, 100).map((e) => e.seq);
}

describe('VM-2222 a transcript after a crash in the middle of an append', () => {
  it('has the entry the node sent again', () => {
    expect(replayAfterCrash(20)).toEqual([1, 2, 3]);
  });

  it('control: without a torn line nothing is missing', () => {
    expect(replayAfterCrash(0)).toEqual([1, 2, 3]);
  });
});
