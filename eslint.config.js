import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  // .claude/**: agents' worktrees are whole checkouts of their own (with their own builds); each is linted where it is
  { ignores: ['dist/**', 'app-dist/**', 'app-stage/**', 'app-stage-v2/**', 'app-stage-share/**', 'release/**', 'node_modules/**', 'data/**', 'qa/**', 'graphify-out/**', '.base-ast/**', 'vendor/**', '.claude/**', 'trailer/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Security review C1 (2026-11-10): gray-matter runs `---js` front matter with eval, so notes are parsed only through
    // server/lib/front-matter.ts, which reads YAML alone.
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.mjs', '**/*.cjs'],
    ignores: ['server/lib/front-matter.ts', 'server/__tests__/front-matter.test.ts'],
    rules: { 'no-restricted-imports': ['error', { paths: [{ name: 'gray-matter', message: 'Parse front matter with server/lib/front-matter.ts (YAML only; gray-matter evaluates ---js front matter).' }] }] },
  },
  {
    // Operational Node scripts (scripts/release.mjs): plain ESM run by Node.
    files: ['scripts/**/*.mjs', 'share/scripts/**/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', fetch: 'readonly', AbortSignal: 'readonly', Buffer: 'readonly' } },
  },
  {
    // The remote door's pairing page script (client/public/remote-pair.js): a plain browser script, served as it is.
    files: ['client/public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { document: 'readonly', location: 'readonly', sessionStorage: 'readonly', localStorage: 'readonly', indexedDB: 'readonly', fetch: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly' } },
  },
  {
    files: ['client/**/*.tsx', 'client/**/*.ts'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
);
