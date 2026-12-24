// VM-2647: a settings save answered after its page was left is no unsaved change any more.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftFromJson, draftToJson, type PendingEdit } from './config.js';
import { dropSavedDraft, dropSavedEdits, registerEditor, withoutSaved } from './configDrafts.js';
import { readTabDraft, writeTabDraft } from './drafts.js';

const set = (value: unknown): PendingEdit => ({ kind: 'set', value });
const kept = (scope: string) => Object.fromEntries(draftFromJson(readTabDraft(scope)));

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('edits a save has stored', () => {
  const sent = new Map([['updates.check_hours', set(15)]]);

  it('leave the kept draft of a closed page; other edits, newer ones and other scopes stay', () => {
    writeTabDraft('global', draftToJson(sent));
    writeTabDraft('project:p1', draftToJson(sent));
    dropSavedDraft('global', sent);
    expect(readTabDraft('global')).toBeNull();
    expect(kept('project:p1')).toEqual({ 'updates.check_hours': set(15) });

    writeTabDraft('global', draftToJson(new Map([...sent, ['a.b', { kind: 'reset' as const }]])));
    dropSavedDraft('global', sent);
    expect(kept('global')).toEqual({ 'a.b': { kind: 'reset' } });

    writeTabDraft('global', draftToJson(new Map([['updates.check_hours', set(24)]])));
    dropSavedDraft('global', sent);
    expect(kept('global')).toEqual({ 'updates.check_hours': set(24) });
    expect(() => dropSavedDraft(undefined, sent)).not.toThrow();
  });

  it('leave a page of the scope that was opened again before the answer', () => {
    let open = draftFromJson(draftToJson(new Map([...sent, ['a.b', set(1)]])));
    const other = vi.fn();
    const offs = [
      registerEditor('global', (s) => void (open = withoutSaved(open, s))),
      registerEditor('project:p1', other),
    ];
    dropSavedEdits('global', sent);
    expect(Object.fromEntries(open)).toEqual({ 'a.b': set(1) });
    expect(withoutSaved(open, sent)).toBe(open);
    offs.forEach((off) => off());
    open = new Map(sent);
    dropSavedEdits('global', sent);
    expect(open.size).toBe(1);
    expect(other).not.toHaveBeenCalled();
  });
});
