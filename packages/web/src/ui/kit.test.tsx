import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { allowsFullAccess, RunPlacePills, RunStatusPill, statusTone } from './kit.js';

describe('RunPlacePills (task 467)', () => {
  it('host and root badges; nothing for a container run as a user', () => {
    expect(renderToString(<RunPlacePills run={{ runtime: 'docker', as_root: false }} />)).toBe('');
    const html = renderToString(<RunPlacePills run={{ runtime: 'host', as_root: true }} />);
    expect(html).toContain('>host<');
    expect(html).toContain('>root<');
  });
});

describe('gate session badge (task VM-657)', () => {
  it('the gate session of parallel test sessions shows `gate`; other roles show nothing', () => {
    expect(renderToString(<RunPlacePills run={{ as_root: false, test_role: 'gate' }} />)).toContain('>gate<');
    expect(renderToString(<RunPlacePills run={{ as_root: false, test_role: 'tasks' }} />)).toBe('');
    expect(renderToString(<RunPlacePills run={{ as_root: false, test_role: null }} />)).toBe('');
  });
});

describe('full machine access badges (task VM-36)', () => {
  it('every full-access run shows the red badge; nodes allow it by their setting', () => {
    const html = renderToString(<RunPlacePills run={{ runtime: 'host', as_root: false, full_access: true }} />);
    expect(html).toContain('>full access<');
    expect(html).toContain('>host<');
    expect(
      renderToString(<RunPlacePills run={{ runtime: 'docker', as_root: true, full_access: false }} />),
    ).not.toContain('full access');
    expect(allowsFullAccess({ effective_settings: { 'runtime.allow_full_access': true } })).toBe(true);
    expect(allowsFullAccess({ effective_settings: { 'runtime.allow_full_access': false } })).toBe(false);
    expect(allowsFullAccess({})).toBe(false);
  });
});

describe('status tones (VM-377, VM-400)', () => {
  it('limited and lost runs are red like failed ones', () => {
    expect(statusTone('lost')).toBe('red');
    expect(statusTone('limited')).toBe('red');
    expect(statusTone('failed')).toBe('red');
  });
});

describe('RunStatusPill (VM-1260)', () => {
  it('an idle session is "sleeping" everywhere a run status shows; other statuses as StatusPill', () => {
    expect(renderToString(<RunStatusPill status="idle" />)).toContain('>sleeping<');
    expect(renderToString(<RunStatusPill status="idle" />)).not.toContain('>idle<');
    expect(renderToString(<RunStatusPill status="succeeded" />)).toContain('>succeeded<');
  });
});
