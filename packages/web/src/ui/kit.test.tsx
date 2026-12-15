import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import {
  allowsFullAccess,
  CardHeader,
  ErrorLine,
  faultProps,
  RunPlacePills,
  RunStatusPill,
  statusTone,
} from './kit.js';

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

describe('CardHeader wrap (VM-763, VM-1828)', () => {
  it('a wrapping header lets the right part go below the title and stay within the row', () => {
    const html = renderToString(<CardHeader wrap title="Preview DNS" right={<span>now: x.sslip.io (default)</span>} />);
    expect(html).toContain('flex-wrap');
    expect(html).toContain('max-w-full');
    expect(renderToString(<CardHeader title="T" right={<span>r</span>} />)).not.toContain('flex-wrap');
  });
});

describe('ErrorLine and faultProps (VM-2103)', () => {
  it('an error line is an alert, keeps its classes red and carries the id fields point at', () => {
    const html = renderToString(
      <ErrorLine id="e1" className="mt-2 text-[12px]" data-save-error>
        Name: already taken
      </ErrorLine>,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('id="e1"');
    expect(html).toContain('class="mt-2 text-[12px] text-red"');
    expect(html).toContain('data-save-error="true"');
    expect(renderToString(<ErrorLine>x</ErrorLine>)).toBe('<p role="alert" class="text-red">x</p>');
  });

  it('only the field the refusal names is marked invalid', () => {
    const refused = new ApiError(400, 'validation_failed', 'x', { field: 'title' });
    expect(faultProps(refused, 'title', 'err')).toEqual({ 'aria-invalid': true, 'aria-describedby': 'err' });
    expect(faultProps(refused, ['name', 'title'], 'err')).toEqual({ 'aria-invalid': true, 'aria-describedby': 'err' });
    expect(faultProps(refused, 'key', 'err')).toEqual({});
    expect(faultProps(new ApiError(500, 'internal', 'boom'), 'title', 'err')).toEqual({});
    expect(faultProps(null, 'title', 'err')).toEqual({});
  });
});
