'use strict';

const init = require('eslint-config-metarhia');

module.exports = [
  { ignores: ['metacom.iife.js', '.example/**'] },
  ...init,
  {
    files: ['metacom.mjs', 'browser/*.mjs', 'examples/webrtc/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: {
        crypto: 'readonly',
      },
    },
  },
  {
    // The builder writes all names imported from a package on one line
    files: ['metacom.mjs'],
    rules: { 'max-len': 'off' },
  },
];
