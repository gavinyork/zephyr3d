import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import importPlugin from 'eslint-plugin-import';
import prettierPlugin from 'eslint-plugin-prettier';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default [
  {
    ignores: [
      '**/*.d.ts',
      '**/dist/**',
      '.rush/**',
      'common/temp/**',
      '**/vendor/**',
      'web/**',
      '**/node_modules/**'
    ]
  },
  {
    files: ['src/**/*.{js,jsx}'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.es2021,
        ...globals.node
      }
    }
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2021,
        sourceType: 'module',
        projectService: true,
        tsconfigRootDir: __dirname
      },
      globals: {
        ...globals.browser,
        ...globals.es2021
      }
    },
    plugins: {
      '@typescript-eslint': tseslint,
      import: importPlugin,
      prettier: prettierPlugin
    },
    rules: {
      ...eslintConfigPrettier.rules,

      curly: ['error', 'all'],
      'import/no-cycle': ['error', { maxDepth: Infinity }],
      'no-explicit-any': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_'
        }
      ],
      'no-empty-function': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-empty-interface': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/consistent-type-imports': 'warn',
      '@typescript-eslint/ban-types': 'off',
      '@typescript-eslint/no-unsafe-declaration-merging': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-duplicate-enum-values': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      'prettier/prettier': 'error'
    },
    settings: {
      'import/resolver': {
        typescript: true
      }
    }
  },
  {
    // The old paths of moved assets still lead to them, so that writing files takes some care
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          'CallExpression[callee.property.name=/^(writeFile|copyFile|copyFileEx|deleteFile|deleteDirectory|resolvePath)$/]',
          'CallExpression[callee.property.name="move"][callee.object.name=/fs$/i]',
          'CallExpression[callee.property.name="move"][callee.object.property.name=/fs$/i]'
        ].map((selector) => ({
          selector,
          message:
            'Use AssetFile, writeAsset, copyAssetFile or currentAssetPath (core/services/assetfiles), or AssetReferenceService to move and delete assets.'
        }))
      ]
    }
  },
  {
    // These are what the above is made of, or write files that are not assets
    files: [
      'src/core/build/**/*.ts',
      'src/core/services/{assetfiles,assetmeta,assetpreload,assetreferences,checkpoints}.ts',
      'src/core/services/{derivedassets,electronfs,impostorbaker,sdfbaker}.ts',
      'src/core/services/{jsminify,pipelinecache,project,systemplugin}.ts',
      'src/helpers/downloader.ts',
      'src/helpers/projecttemplates/**/*.ts',
      'src/views/dlg/{projectsettingsdlg,systempluginsdlg}.ts'
    ],
    rules: {
      'no-restricted-syntax': 'off'
    }
  }
];
