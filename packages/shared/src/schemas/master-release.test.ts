// The command that installs an available master release (VM-1582): config `updates.command` with {tag}, else the
// install.sh --update line of an install.sh install, else none.
import { describe, expect, it } from 'vitest';
import { masterUpdateHowTo } from './master-release.js';

const URL = 'https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh';

describe('masterUpdateHowTo', () => {
  it('the configured command wins, every {tag} replaced', () => {
    expect(
      masterUpdateHowTo({
        command: ' deploy.sh --tag {tag} --note {tag} ',
        install: { method: 'install.sh', dir: null },
        tag: 'v0.6.0',
      }),
    ).toEqual({
      install: { method: 'install.sh', dir: null },
      command: 'deploy.sh --tag v0.6.0 --note v0.6.0',
      source: 'config',
    });
  });

  it('an install.sh install: the --update line; the default dir is left out, another one given', () => {
    expect(
      masterUpdateHowTo({
        command: null,
        install: { method: 'install.sh', dir: '/opt/vibemachine' },
        tag: '0.6.1-nightly.20261209',
      }).command,
    ).toBe(`curl -fsSL ${URL} | sudo sh -s -- --update --version 0.6.1-nightly.20261209`);
    expect(
      masterUpdateHowTo({ command: '', install: { method: 'install.sh-source', dir: '/srv/my vibem' }, tag: 'v0.6.0' }),
    ).toMatchObject({
      command: `curl -fsSL ${URL} | sudo sh -s -- --update --version v0.6.0 --dir '/srv/my vibem'`,
      source: 'install.sh',
    });
  });

  it('no tag: no command; no install.sh and no config: none', () => {
    expect(masterUpdateHowTo({ command: 'deploy.sh {tag}', install: null, tag: null })).toEqual({
      install: null,
      command: null,
      source: 'config',
    });
    expect(masterUpdateHowTo({ command: null, install: { method: 'compose', dir: null }, tag: 'v0.6.0' })).toEqual({
      install: { method: 'compose', dir: null },
      command: null,
      source: 'none',
    });
  });

  it('a strange tag is quoted for the shell', () => {
    expect(masterUpdateHowTo({ command: 'deploy.sh --tag {tag}', install: null, tag: "v1'; rm -rf /" }).command).toBe(
      `deploy.sh --tag 'v1'\\''; rm -rf /'`,
    );
  });
});
