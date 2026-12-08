import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

/**
 * Deliberately small rule set: this is a lint net for real defects, not a style
 * police. Formatting differences are left to review so the noise stays low.
 */
export default tseslint.config(
  {
    ignores: ['node_modules/**', 'web-dist/**', 'word-addin-dist/**', '.tmp-*/**', 'dist/**'],
  },
  ...tseslint.configs.recommended,
  {
    files: ['web/src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // Registering the plugin makes the existing eslint-disable directives valid.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    rules: {
      // TypeScript already enforces this; the JS rule misreads type-only imports.
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      // `catch {}` is used intentionally where a failure must not break the flow.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'eqeqeq': ['error', 'smart'],
      'no-var': 'error',
      'prefer-const': 'warn',
    },
  },
);
