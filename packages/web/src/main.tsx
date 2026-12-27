import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, makeQueryClient } from './App.js';
import { startPwa } from './lib/pwa.js';
import { seedEarly } from './lib/seedEarly.js';
import { installAriaKeys } from './ui/ariaKeys.js';
import { watchTheme } from './lib/theme.js';
// Self-hosted fonts (decision 62, OFL-1.1, THIRD_PARTY.md): woff2 subsets bundled by Vite, no external requests.
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';

// The stored theme, kept in step with the OS while it is `system` (VM-2082).
watchTheme();
// Arrow keys in menus, radio groups and tab lists on every page (VM-2053).
installAriaKeys(document);
// Service worker + install prompt (task 85); not in the dev server, whose modules must never be cached.
if (import.meta.env.PROD) startPwa();
const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');
const client = makeQueryClient();
void seedEarly(client).finally(() =>
  createRoot(root).render(
    <StrictMode>
      <App client={client} />
    </StrictMode>,
  ),
);
