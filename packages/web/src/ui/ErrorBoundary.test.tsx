// Render errors stay where they happen (VM-2095): the boundary's state, reset and fallback, rendered without a browser.
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Broken, ErrorBoundary } from './ErrorBoundary.js';

describe('ErrorBoundary (VM-2095)', () => {
  it('a render error becomes its state; non-Error throws are wrapped', () => {
    const err = new TypeError("Cannot read properties of null (reading 'map')");
    expect(ErrorBoundary.getDerivedStateFromError(err)).toEqual({ error: err });
    expect(ErrorBoundary.getDerivedStateFromError('boom').error).toBeInstanceOf(Error);
  });

  it('shows the children until an error, then the message with Reload and Try again', () => {
    const b = new ErrorBoundary({ scope: 'page', children: <p>the page</p> });
    expect(renderToString(b.render() as ReactElement)).toBe('<p>the page</p>');
    b.state = { error: new TypeError("Cannot read properties of null (reading 'map')") };
    const html = renderToString(b.render() as ReactElement);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Something went wrong here');
    expect(html).toContain('The rest of the app still works');
    expect(html).toContain('reading &#x27;map&#x27;');
    expect(html).toMatch(/<button[^>]*>Reload<\/button>/);
    expect(html).toMatch(/<button[^>]*>Try again<\/button>/);
  });

  it('navigating (a new reset key) clears the error; the same key keeps it', () => {
    const b = new ErrorBoundary({ scope: 'page', resetKey: '/board', children: null });
    const set = vi.spyOn(b, 'setState').mockImplementation(() => {});
    b.state = { error: new Error('x') };
    b.componentDidUpdate({ scope: 'page', resetKey: '/board', children: null });
    expect(set).not.toHaveBeenCalled();
    b.componentDidUpdate({ scope: 'page', resetKey: '/inbox', children: null });
    expect(set).toHaveBeenCalledWith({ error: null });
  });

  it('logs the error with its component stack', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('bad row');
    new ErrorBoundary({ scope: 'page', children: null }).componentDidCatch(err, { componentStack: '\n    at Card' });
    expect(log).toHaveBeenCalledWith('VibeMachine: a page failed to render', err, '\n    at Card');
    log.mockRestore();
  });

  it('the app scope fills the screen and does not promise a working rest of the app', () => {
    const html = renderToString(<Broken error={new Error('x')} scope="app" onRetry={() => {}} />);
    expect(html).toMatch(/^<main/);
    expect(html).not.toContain('The rest of the app still works');
  });
});
