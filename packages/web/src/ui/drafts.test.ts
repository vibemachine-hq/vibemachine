// Composer drafts (task VM-83): save, restore, clear by an empty text (a sent message), prune after 30 days, clear all
// on sign-out, and the matching behind the "draft" dots. The hook's browser behaviour is covered by e2e.
import { describe, expect, it } from 'vitest';
import {
  afterSend,
  clearDrafts,
  DRAFT_MAX_AGE_MS,
  DRAFT_PREFIX,
  draftMatches,
  draftSent,
  draftTargets,
  dropDraft,
  hasDraft,
  isSentFile,
  keepDraft,
  newChatDraft,
  pruneDrafts,
  readDraft,
  registerComposer,
  swapDrafts,
  writeDraft,
  type DraftAttachmentStore,
  type DraftKV,
} from './drafts.js';

function kv(): DraftKV & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

describe('composer drafts (VM-83)', () => {
  it('saves and restores per target; an empty or blank text (a sent message) removes it', () => {
    const s = kv();
    writeDraft('controller:P1', 'half a thought\nsecond line', 1, s);
    writeDraft('chat:P1:R1', 'другий чат', 1, s);
    expect(readDraft('controller:P1', s)).toBe('half a thought\nsecond line');
    expect(readDraft('chat:P1:R1', s)).toBe('другий чат');
    expect(readDraft('controller:P2', s)).toBe('');
    expect(hasDraft('controller:P1', s)).toBe(true);
    writeDraft('controller:P1', '   ', 2, s);
    expect(s.map.has(`${DRAFT_PREFIX}controller:P1`)).toBe(false);
    expect(hasDraft('controller:P1', s)).toBe(false);
  });

  it('leaves a message with its files for another composer, and drops both once sent (VM-2593)', async () => {
    const s = kv();
    const files = new Map<string, unknown>();
    const store = {
      put: async (t: string, d: unknown) => void files.set(t, d),
      delete: async (t: string) => void files.delete(t),
    } as unknown as DraftAttachmentStore;
    const target = newChatDraft('P1');
    const photo = { id: 'a', name: 'tv.png' } as never;
    await keepDraft(target, 'clean up the TV', [photo], s, store);
    expect(readDraft(target, s)).toBe('clean up the TV');
    expect(files.get(target)).toEqual([photo]);
    // The dot of the project's chats shows it.
    expect(draftMatches(draftTargets(s), ['chat:P1:'])).toBe(true);
    await dropDraft(target, s, store);
    expect(hasDraft(target, s)).toBe(false);
    expect(files.size).toBe(0);
    const broken = { put: () => Promise.reject(new Error('quota')) } as unknown as DraftAttachmentStore;
    await keepDraft(target, 'text stays', [photo], s, broken);
    expect(readDraft(target, s)).toBe('text stays');
  });

  it('a full storage never throws; unreadable entries read as empty', () => {
    const s = kv();
    s.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    expect(() => writeDraft('controller:P1', 'x', 1, s)).not.toThrow();
    const t = kv();
    t.map.set(`${DRAFT_PREFIX}controller:P1`, '{not json');
    expect(readDraft('controller:P1', t)).toBe('');
    expect(readDraft('controller:P1', null)).toBe('');
  });

  it('prunes drafts older than 30 days and broken ones, keeps the rest and foreign keys', () => {
    const s = kv();
    const now = 100 * 86_400_000;
    writeDraft('old', 'a', now - DRAFT_MAX_AGE_MS - 1, s);
    writeDraft('fresh', 'b', now - 1000, s);
    s.map.set(`${DRAFT_PREFIX}broken`, 'x');
    s.map.set('vm-rail', '1');
    expect(pruneDrafts(now, s).sort()).toEqual(['broken', 'old']);
    expect([...s.map.keys()].sort()).toEqual([`${DRAFT_PREFIX}fresh`, 'vm-rail']);
  });

  it('sign-out clears every draft text and the stored attachments', async () => {
    const s = kv();
    writeDraft('controller:global', 'a', 1, s);
    writeDraft('steer:R1', 'b', 1, s);
    s.map.set('vm-theme', 'dark');
    let cleared = 0;
    const store = { clear: async () => void cleared++ } as unknown as DraftAttachmentStore;
    clearDrafts(s, store);
    await Promise.resolve();
    expect([...s.map.keys()]).toEqual(['vm-theme']);
    expect(cleared).toBe(1);
  });

  it('swaps text and attachments of two targets whose conversations changed places (VM-2527)', async () => {
    const [main, side] = ['controller:global', 'controller:global:C1'];
    const s = kv();
    const log: string[] = [];
    const store = { swap: async (a: string, b: string) => void log.push(`swap ${a} ${b}`) };
    writeDraft(main, 'for the old main chat', 1, s);
    writeDraft(side, 'for the side', 2, s);
    // The open composer has text it has not saved yet; it goes along with its conversation.
    const off = registerComposer({
      flush: () => writeDraft(side, 'for the side chat', 3, s),
      reload: (targets, part) => void log.push(`reload ${part} ${targets.join(' ')}: ${readDraft(main, s)}`),
      sent: () => undefined,
    });
    await swapDrafts(main, side, s, store as unknown as DraftAttachmentStore);
    off();
    expect(readDraft(main, s)).toBe('for the side chat');
    expect(readDraft(side, s)).toBe('for the old main chat');
    expect(log).toEqual([
      `reload text ${main} ${side}: for the side chat`,
      `swap ${main} ${side}`,
      `reload attachments ${main} ${side}: for the side chat`,
    ]);
    // Only one has a draft: it moves, nothing stays behind; failing attachments do not reject.
    writeDraft(side, '', 4, s);
    const broken = { swap: () => Promise.reject(new Error('no IndexedDB')) } as unknown as DraftAttachmentStore;
    await swapDrafts(main, side, s, broken);
    expect(draftTargets(s)).toEqual([side]);
    expect(log).toHaveLength(3);
  });

  it('what was typed behind a message while it was sent stays, without the message (VM-2584)', async () => {
    expect(afterSend('First', 'First')).toBe('');
    expect(afterSend(' First\n', 'First')).toBe('');
    expect(afterSend('First and a second', 'First')).toBe('and a second');
    expect(afterSend('First\n\nSecond\nline', 'First ')).toBe('Second\nline');
    expect(afterSend('Something else', 'First')).toBe('Something else');
    expect(afterSend('', 'First')).toBe('');
    // Files only: the text is not part of the message.
    expect(afterSend('typed since', '')).toBe('typed since');
    // An edited message gives the box back to the text it replaced, unless there is something newer.
    expect(afterSend('First', 'First', 'before')).toBe('before');
    expect(afterSend('First more', 'First', 'before')).toBe('more');
    const s = kv();
    writeDraft('steer:R9', 'First note and a second one', 1, s);
    await draftSent('steer:R9', { text: 'First note', files: [] }, '', s, null);
    expect(readDraft('steer:R9', s)).toBe('and a second one');
  });

  it('a sent message leaves the stored draft and the open composers; what changed since stays (VM-2637)', async () => {
    const s = kv();
    const removed: string[][] = [];
    const store = { remove: async (ids: string[]) => void removed.push(ids) } as unknown as DraftAttachmentStore;
    const target = 'steer:R1';
    const told: string[] = [];
    // A composer opened again since the send, with text it has not saved yet.
    let unsaved = 'Use pnpm, not npm';
    const off = registerComposer({
      flush: () => writeDraft(target, unsaved, 2, s),
      reload: () => undefined,
      sent: (to, m, next) => void told.push(`${to} ${m.files.join()} [${next}]`),
    });
    writeDraft('steer:R2', 'Use pnpm, not npm', 1, s);
    await draftSent(target, { text: 'Use pnpm, not npm ', files: ['f1'] }, '', s, store);
    expect(readDraft(target, s)).toBe('');
    expect(readDraft('steer:R2', s)).toBe('Use pnpm, not npm');
    expect(told).toEqual(['steer:R1 f1 []']);
    expect(removed).toEqual([['f1']]);
    expect(isSentFile('f1')).toBe(true);
    expect(isSentFile('f2')).toBe(false);
    unsaved = 'and another thing';
    await draftSent(target, { text: 'Use pnpm, not npm', files: [] }, '', s, store);
    expect(readDraft(target, s)).toBe('and another thing');
    // An edited message gives the box back to the text it replaced; a failing IndexedDB does not reject.
    const broken = { remove: () => Promise.reject(new Error('gone')) } as unknown as DraftAttachmentStore;
    await draftSent(target, { text: 'and another thing', files: ['f2'] }, 'half a thought', s, broken);
    expect(readDraft(target, s)).toBe('half a thought');
    off();
  });

  it('dots: exact targets or prefixes ending in ":" match saved drafts', () => {
    const s = kv();
    writeDraft('controller:P1', 'a', 1, s);
    writeDraft('chat:P1:R9', 'b', 1, s);
    const targets = draftTargets(s);
    expect(targets.sort()).toEqual(['chat:P1:R9', 'controller:P1']);
    expect(draftMatches(targets, ['controller:P1'])).toBe(true);
    expect(draftMatches(targets, ['controller:P2'])).toBe(false);
    expect(draftMatches(targets, ['chat:P1:'])).toBe(true);
    expect(draftMatches(targets, ['chat:P2:'])).toBe(false);
    expect(draftMatches(targets, ['chat:P1'])).toBe(false);
  });
});
