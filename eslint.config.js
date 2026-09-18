// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// ESLint setup: the shared GNOME rules (the same package GNOME Shell uses)
// plus the globals of the environments the files run in.

import gnome from 'eslint-config-gnome';

export default [
    ...gnome.configs.recommended,
    {
        ignores: ['node_modules/', 'locale/', 'schemas/', 'po/'],
    },
    {
        files: ['extension.js', 'tests/test-fixtures.js', 'tests/test-real.js'],
        languageOptions: {
            globals: {
                global: 'readonly',
            },
        },
    },
];
