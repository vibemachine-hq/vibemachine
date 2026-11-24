import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from './App.js';

describe('web smoke', () => {
  it('renders the product name', () => {
    expect(renderToString(<App />)).toContain('VibeMachine');
  });
});
