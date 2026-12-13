import { describe, expect, it } from 'vitest';
import { isUiPath, pairUiShots, parseUiShot, uiPreviewUrl, uiScreenSlug, uiShotName } from './ui-shots.js';

describe('ui shots (VM-1777)', () => {
  it('names and parses shots', () => {
    expect(uiShotName({ phase: 'before', width: 1280, screen: 'Task drawer' })).toBe('ui-before-1280-task-drawer.png');
    expect(uiShotName({ phase: 'test', width: 390, screen: '!!' }, 'JPG')).toBe('ui-test-390-screen.jpg');
    expect(parseUiShot('ui-after-390-board.png')).toEqual({ phase: 'after', width: 390, screen: 'board' });
    expect(parseUiShot('UI-Before-1280-Board.PNG')).toEqual({ phase: 'before', width: 1280, screen: 'board' });
    for (const n of ['board.png', 'ui-during-1280-board.png', 'ui-after-1280-board.txt', 'ui-after-x-board.png']) {
      expect(parseUiShot(n)).toBeNull();
    }
    expect(uiScreenSlug('  Inbox › Card  ')).toBe('inbox-card');
  });

  it('pairs shots per screen and width, newest per phase', () => {
    const a = (name: string, created_at: string) => ({ name, created_at });
    const pairs = pairUiShots([
      a('ui-after-390-board.png', '2026-12-13T02:00:00Z'),
      a('ui-before-1280-board.png', '2026-12-13T01:00:00Z'),
      a('ui-after-1280-board.png', '2026-12-13T02:00:00Z'),
      a('ui-after-1280-board.png', '2026-12-13T03:00:00Z'),
      a('ui-test-1280-board.png', '2026-12-13T04:00:00Z'),
      a('ui-before-1280-inbox.png', '2026-12-13T01:00:00Z'),
      a('notes.txt', '2026-12-13T01:00:00Z'),
    ]);
    expect(pairs.map((p) => `${p.screen}@${p.width}`)).toEqual(['board@1280', 'board@390', 'inbox@1280']);
    expect(pairs[0]!.after!.created_at).toBe('2026-12-13T03:00:00Z');
    expect(pairs[0]!.test!.name).toBe('ui-test-1280-board.png');
    expect(pairs[1]!.before).toBeNull();
  });

  it('accepts only http(s) preview links', () => {
    expect(uiPreviewUrl(' https://pr-12.preview.example.com/app \n')).toBe('https://pr-12.preview.example.com/app');
    expect(uiPreviewUrl('javascript:alert(1)')).toBeNull();
    expect(uiPreviewUrl('')).toBeNull();
  });

  it('tells UI paths from the rest', () => {
    for (const p of [
      'packages/web/src/pages/board/TaskDrawer.tsx',
      'packages/web/src/styles.css',
      'src/components/Button.vue',
      'app/views/index.html.erb',
      'packages/web/src/lib/format.ts',
    ]) {
      expect(isUiPath(p), p).toBe(true);
    }
    for (const p of [
      'packages/master/src/tasks/service.ts',
      'packages/web/src/pages/board/TaskDrawer.test.tsx',
      'e2e/screens-board.spec.ts',
      'docs/DESIGN.md',
      'packages/web/package.json',
      'packages/master/src/prompts/__snapshots__/builder.test.ts.snap',
    ]) {
      expect(isUiPath(p), p).toBe(false);
    }
  });
});
