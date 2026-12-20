import base from '@homelab/config/eslint';

export default [
  ...base,
  {
    rules: {
      /*
       * Disabled for NestJS. `import type` erases the import at runtime, and
       * NestJS resolves constructor dependencies from the decorator metadata
       * that emitDecoratorMetadata writes from those same imports. Applying
       * this rule to a provider turns its dependency into `undefined` at boot
       * ("Nest can't resolve dependencies of ..."), and the rule cannot tell
       * an injected class from a plain type.
       */
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
];
