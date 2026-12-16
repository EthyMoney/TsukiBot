import { defineConfig } from 'eslint/config';
import globals from 'globals';
import js from '@eslint/js';

const sharedRules = {
  ...js.configs.recommended.rules,
  indent: ['error', 2, { SwitchCase: 1 }],
  'linebreak-style': ['error', 'unix'],
  quotes: ['error', 'single', { avoidEscape: true }],
  semi: ['error', 'always'],
  'no-redeclare': ['error', { builtinGlobals: false }]
};

export default defineConfig([
  {
    ignores: ['node_modules/**', 'common/**', 'chartscreens/**', 'stuff/**']
  },
  {
    files: ['**/*.js', '**/*.cjs'],
    ignores: ['src/dashboard/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: {
        ...globals.node
      }
    },
    rules: sharedRules
  },
  {
    files: ['main.js'],
    languageOptions: {
      globals: {
        ...globals.node,
        // Used inside Puppeteer page.evaluate() browser callbacks.
        document: 'readonly',
        Image: 'readonly'
      }
    }
  },
  {
    files: ['src/dashboard/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: {
        ...globals.browser,
        Chart: 'readonly'
      }
    },
    rules: sharedRules
  },
  {
    files: ['eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node
      }
    },
    rules: sharedRules
  }
]);
