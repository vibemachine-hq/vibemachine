// Template files and the editor's draft (VM-2843).
import type { ProjectTemplate } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import {
  bundleOf,
  changesOf,
  draftOf,
  draftProblems,
  mergeFiles,
  readPicked,
  readTemplateFile,
  templateErrorMessage,
  templateFileText,
  templateRefusal,
} from './model.js';

const t = {
  name: 'team',
  title: 'Team',
  description: 'Ours',
  bundle: {
    files: [{ path: 'a.md', content: 'A' }],
    repos: [{ name: 'app', role: 'code' }],
    config: { verification: { level: 'quick' } },
    automations: [],
    milestones: [{ title: 'M', acceptance: ['one', 'two\nlines'] }],
    skills: [{ content: 'S', files: { 'x.sh': 'echo' } }],
    prompts: [{ name: 'rules.dev', body: 'P' }],
  },
} as unknown as ProjectTemplate;

describe('template file', () => {
  it('a downloaded template reads back the same; a bare bundle works too', () => {
    const { name, title, description, bundle } = t;
    expect(readTemplateFile(templateFileText(t))).toEqual({ name, title, description, bundle });
    expect(readTemplateFile('{"files":[]}')).toEqual({ bundle: { files: [] } });
  });

  it('says what is wrong with a file that is none', () => {
    expect(() => readTemplateFile('nope')).toThrow('not valid JSON');
    expect(() => readTemplateFile('[]')).toThrow('JSON object');
    expect(() => readTemplateFile('{"bundle":[]}')).toThrow('bundle: must be an object');
    expect(() => readTemplateFile('{"bundle":{},"title":3}')).toThrow('title: must be a text');
  });
});

describe('editor draft', () => {
  it('an untouched draft changes nothing; an edit keeps repos, config and extra skill files', () => {
    const d = draftOf(t);
    expect(changesOf(d, t)).toBeNull();
    expect(bundleOf(d, t.bundle)).toEqual(t.bundle);
    expect(changesOf({ ...d, title: 'New' }, t)).toEqual({ title: 'New' });
    d.files[0]!.content = 'B';
    expect(changesOf(d, t)).toEqual({ bundle: { ...t.bundle, files: [{ path: 'a.md', content: 'B' }] } });
  });

  it('names what is missing or wrong', () => {
    const d = draftOf(t);
    expect(draftProblems(d)).toEqual([]);
    const texts = draftProblems({
      title: ' ',
      description: '',
      files: [
        { id: 1, path: '../x', content: '' },
        { id: 2, path: 'a', content: '' },
        { id: 3, path: 'a', content: '' },
        { id: 4, path: '', content: '' },
      ],
      milestones: [{ id: 5, title: '', acceptance: '' }],
      skills: [{ id: 6, content: ' ' }],
      prompts: [{ id: 7, name: 'Bad Name', body: '' }],
    }).map((p) => `${p.field}: ${p.text}`);
    expect(texts).toHaveLength(7);
    expect(texts[1]).toContain('files-1: ../x');
    expect(texts[2]).toBe('files-3: a is listed twice.');
    expect(texts[6]).toContain('“Bad Name”');
  });

  it('picked files: known names go to their place, the same path replaces, binaries are refused', async () => {
    const file = (name: string, text: string) => ({ name, text: async () => text });
    const read = await readPicked([file('setup.sh', 'x'), file('README.md', 'r'), file('a.png', '\0')]);
    expect(read.files.map((f) => f.path)).toEqual(['.vibemachine/setup.sh', 'README.md']);
    expect(read.refused).toEqual(['a.png is not a text file.']);
    const merged = mergeFiles(draftOf(t).files, [{ path: 'a.md', content: 'new' }, ...read.files]);
    expect(merged.map((f) => `${f.path}=${f.content}`)).toEqual(['a.md=new', '.vibemachine/setup.sh=x', 'README.md=r']);
  });
});

describe('refusals', () => {
  it('an invalid bundle names the field with its place', () => {
    const err = new ApiError(400, 'validation_failed', 'invalid request body', [
      { path: 'body.bundle.milestones.1.title', message: 'Too small: expected string to have >=1 characters' },
      { path: 'body.bundle', message: 'Unrecognized key: "filez"' },
    ]);
    expect(templateErrorMessage(err)).toBe('milestones[2].title: must not be empty; unknown field "filez".');
  });

  it('a stale version says what saving again does', () => {
    const err = new ApiError(409, 'version_conflict', 'stale version', { current: { version: 4 } });
    expect(templateErrorMessage(err)).toContain('Save again to replace');
  });

  it('only the owner may change templates', () => {
    expect(templateRefusal('owner')).toBeNull();
    expect(templateRefusal(undefined)).toBeNull();
    expect(templateRefusal('controller:P1')).toContain('Only the owner');
  });
});
