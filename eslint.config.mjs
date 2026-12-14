import coreWebVitals from 'eslint-config-next/core-web-vitals'

export default [
  {
    ignores: [
      '.next/**',
      'prop-model/**',
      'playwright-report/**',
      'test-results/**',
      'public/**',
      'graphify-out/**',
      'next-env.d.ts',
    ],
  },
  ...coreWebVitals,
]
