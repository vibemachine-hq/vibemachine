import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['.claude/**', '**/dist/**', '**/node_modules/**', '**/coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'smart'],
      'no-console': 'off',
    },
  },
  {
    files: ['packages/web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      // VM-1072: scrollIntoView() returns a Promise in current Chromium; a concise effect body hands it to React as
      // the cleanup and the page goes blank. Effects that scroll use a block body.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.name=/^use(Layout|Insertion)?Effect$/] > ArrowFunctionExpression[expression=true] CallExpression[callee.property.name='scrollIntoView']",
          message: 'Use a block body: scrollIntoView() may return a Promise, which React would call as the cleanup.',
        },
        {
          // VM-2103: a failed action's message is announced; a bare red <p> is silent for screen readers. (esquery
          // cannot start a :has() with a child combinator followed by a descendant one, hence the attribute path.)
          selector:
            "JSXElement[openingElement.name.name='p']:has(JSXAttribute[name.name='className'] > Literal[value=/(^| )text-red( |$)/]):not(:has(JSXAttribute[name.name='role'])):has(CallExpression[callee.name='errorMessage'])",
          message: 'Show an error message with <ErrorLine> from ui/kit (role="alert", VM-2103), not a bare red <p>.',
        },
        {
          // VM-2114: an ErrorLine (or any role="alert") inside another role="alert" is announced twice and the page
          // has two alerts where one is meant. (Nested :has() because a :has(> A > B) chain never matches.)
          selector:
            "JSXElement:has(> JSXOpeningElement:has(> JSXAttribute[name.name='role'][value.value='alert'])) JSXElement:matches([openingElement.name.name='ErrorLine'], :has(> JSXOpeningElement:has(> JSXAttribute[name.name='role'][value.value='alert'])))",
          message: 'No alert inside a role="alert": <ErrorLine> is one already, drop the outer role (VM-2114).',
        },
        {
          // VM-2601: a hook called only on one side of a condition changes the order of the hooks when the condition
          // flips on an open page, and React replaces the page with an error.
          selector:
            ':matches(ConditionalExpression > .consequent, ConditionalExpression > .alternate, LogicalExpression > .right, IfStatement > .consequent, IfStatement > .alternate):matches(CallExpression[callee.name=/^use[A-Z]/], :has(CallExpression[callee.name=/^use[A-Z]/]))',
          message: 'Call hooks unconditionally; put the condition on the result (VM-2601).',
        },
        {
          // VM-2692: without a locale a date or number follows the browser's language inside the English UI.
          selector:
            "CallExpression[callee.property.name=/^toLocale(Date|Time)?String$/]:matches([arguments.length=0], [arguments.0.type='ArrayExpression'], [arguments.0.type='Identifier'][arguments.0.name='undefined'])",
          message: "Name the locale: fullTime/clock/shortDay from ui/format, else 'en-GB' for dates (VM-2692).",
        },
        {
          // VM-2796: orange is the main action and what waits for the owner; a text link (or a button that looks like
          // one) is blue. Seen by its underline, in a plain string or a template.
          selector:
            ':matches(Literal[value=/(^| )text-ac( |$)/][value=/underline/], TemplateElement[value.raw=/(^| )text-ac( |$)/][value.raw=/underline/])',
          message: 'Text links are blue: text-blue hover:underline, not text-ac (VM-2796).',
        },
      ],
    },
  },
  {
    // VM-1215: an explicit e2e timeout is a budget for a test running alone; under load it must stretch like the
    // defaults: `{ timeout: loadMs(20_000) }` (e2e/fixtures.ts). A deliberate upper bound keeps its number with an
    // eslint-disable comment saying why. playwright.config.ts computes the load itself.
    files: ['e2e/**/*.ts'],
    ignores: ['e2e/playwright.config.ts', 'e2e/qa.config.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Property[key.name='timeout'] > Literal.value[raw=/^[0-9]/]",
          message: 'Stretch explicit e2e timeouts by the load: timeout: loadMs(ms) from e2e/fixtures.ts (VM-1215).',
        },
        {
          selector: "Property[key.name='timeout'] > BinaryExpression.value:not(:has(Identifier[name=/^(LOAD|load)$/]))",
          message: 'Stretch explicit e2e timeouts by the load: timeout: loadMs(ms) from e2e/fixtures.ts (VM-1215).',
        },
      ],
    },
  },
  {
    // Design and research runs' tool scripts (VM-1615, VM-2211): Node scripts whose page.evaluate callbacks run in the
    // browser. Their `/* global document, window */` comments stay valid (no redeclare error for a built-in global).
    files: ['docs/design/**/*.{js,mjs}', 'docs/research/**/*.{js,mjs}'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: { 'no-redeclare': ['error', { builtinGlobals: false }] },
  },
  {
    // The PWA service worker (task 85).
    files: ['packages/web/public/sw.js'],
    languageOptions: { globals: { ...globals.serviceworker } },
  },
  prettier,
);
