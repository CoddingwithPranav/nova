import base from '@homelab/config/eslint';

export default [
  ...base,
  { ignores: ['.next/**', 'next-env.d.ts'] },
];
