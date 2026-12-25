// Attachment names (VM-2648): the user's own name in any script; the workspace file in ASCII, every name its own.
import { describe, expect, it } from 'vitest';
import { ArtifactName } from './artifact.js';
import { ATTACHMENT_PATH, attachmentFileName, attachmentPathName } from './attachment.js';

const GIVEN = [
  'Договор поставки.pdf',
  'Договор возврата.pdf',
  '設計図面.txt',
  'Zeichnung größe.txt',
  '«Акт» № 7 — копія.pdf',
  '📊.csv',
  'हिन्दी.md',
  'report (final), v2.pdf',
  '日'.repeat(200) + '.txt',
  'x'.repeat(300) + '.log',
];

describe('attachment names (task VM-2648)', () => {
  it('keeps names in any script', () => {
    for (const n of GIVEN.slice(0, 8)) expect(attachmentFileName(n)).toBe(n);
  });

  it('makes names safe: no path, control, quote or direction characters; plain spaces, composed letters', () => {
    expect(attachmentFileName('C:\\files\\Договор.pdf')).toBe('Договор.pdf');
    expect(attachmentFileName('../../етс/passwd')).toBe('passwd');
    expect(attachmentFileName('..-б"\n<я>.txt')).toBe('б___я_.txt');
    expect(attachmentFileName('a\u202egpj.exe')).toBe('agpj.exe');
    expect(attachmentFileName('Shot 3.04\u202fPM.png')).toBe('Shot 3.04 PM.png');
    expect(attachmentFileName('gro\u0308ße.txt')).toBe('größe.txt');
    expect(attachmentFileName('a:b.txt')).toBe('a_b.txt');
    expect(attachmentFileName('???.txt')).toBe('attachment.txt');
    expect(attachmentFileName('')).toBe('attachment');
  });

  it('every name is valid for artifacts and as a workspace path, short enough for a file, and stable', () => {
    for (const n of GIVEN.map(attachmentFileName)) {
      expect(ArtifactName.safeParse(n).success, n).toBe(true);
      expect(attachmentFileName(n)).toBe(n);
      expect(n.length).toBeLessThanOrEqual(120);
      expect(Buffer.byteLength(n)).toBeLessThanOrEqual(200);
      const path = attachmentPathName(`213059-${n}`);
      expect(`attachments/2026-12-24/${path}`).toMatch(ATTACHMENT_PATH);
      expect(attachmentPathName(path)).toBe(path);
    }
    expect(attachmentFileName(GIVEN[8]!)).toMatch(/^日+\.txt$/);
  });

  it('paths: ASCII names as they are, others told apart', () => {
    expect(attachmentPathName('213059-report (final).pdf')).toBe('213059-report (final).pdf');
    expect(attachmentPathName('213059-Zeichnung größe.txt')).toMatch(/^213059-Zeichnung grosse-[0-9a-f]{8}\.txt$/);
    expect(attachmentPathName('213059-Договор 7.pdf')).toMatch(/^213059-7-[0-9a-f]{8}\.pdf$/);
    expect(attachmentPathName('設計図面.txt')).toMatch(/^attachment-[0-9a-f]{8}\.txt$/);
    expect(new Set(GIVEN.map(attachmentPathName)).size).toBe(GIVEN.length);
  });

  it('artifact names refuse paths, control and invisible characters', () => {
    for (const n of ['a/b', 'a\\b', 'a\nb', ' a', '-a', 'a\u202eb', 'a"b', ''])
      expect(ArtifactName.safeParse(n).success, JSON.stringify(n)).toBe(false);
  });
});
