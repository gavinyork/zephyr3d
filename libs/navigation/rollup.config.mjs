import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { swc } from 'rollup-plugin-swc3';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import dts from 'rollup-plugin-dts';
import copy from 'rollup-plugin-copy';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const outDir = path.join(__dirname, 'dist', 'recast');
const glueFile = require.resolve('@recast-navigation/wasm/wasm');
const licenseFile = path.join(path.dirname(glueFile), '..', 'LICENSE');

/**
 * `@recast-navigation/core` falls back to a build of the library with the WebAssembly module inlined
 * when it is given none. This package always gives it one, so that megabyte stays out.
 */
function withoutInlinedModule() {
  const id = '\0recast-inlined';
  return {
    name: 'without-inlined-module',
    resolveId(source) {
      return source === '@recast-navigation/wasm' ? id : null;
    },
    load(source) {
      return source === id ? 'export default null;' : null;
    }
  };
}

/**
 * In the main build, src/recast_bundle.ts is not compiled but replaced by the single file built from
 * it below; `output.paths` maps the id to that file. Only modules at the root of src import it.
 */
const RECAST_BUNDLE_ID = 'zephyr3d-recast-bundle';
function recastBundleExternal() {
  return {
    name: 'recast-bundle-external',
    resolveId(source) {
      return source === './recast_bundle' ? { id: RECAST_BUNDLE_ID, external: true } : null;
    }
  };
}

/**
 * The licenses that have to go with the library: that of its JavaScript wrapper, which its package
 * has, and that of Recast & Detour, which is only in the header of the glue.
 */
function licenses() {
  return {
    name: 'recast-licenses',
    writeBundle() {
      const glue = fs.readFileSync(glueFile, 'utf8');
      const header = glue
        .slice(0, glue.indexOf('\nvar '))
        .split(/\r?\n/)
        .map((line) => line.replace(/^\/\/ ?/, '').trimEnd());
      const start = header.findIndex((line) => line.startsWith('Copyright (c)'));
      const text = header.slice(start).join('\n').trim();
      if (start < 0 || !text.includes('altered from any source distribution')) {
        throw new Error('The license of Recast & Detour is not where it was in the glue');
      }
      fs.writeFileSync(
        path.join(outDir, 'LICENSE'),
        `recast-navigation (https://github.com/isaac-mason/recast-navigation-js)\n\n${fs
          .readFileSync(licenseFile, 'utf8')
          .trim()}\n\n${'-'.repeat(80)}\n\nRecast & Detour (https://github.com/recastnavigation/recastnavigation)\n\n${text}\n`
      );
    }
  };
}

function getTargetDts() {
  return {
    input: './src/index.ts',
    output: [{ file: './dist/index.d.ts', format: 'es' }],
    external: (id) => /@zephyr3d\//.test(id) || /@recast-navigation\//.test(id),
    plugins: [dts()]
  };
}

/** The library as one file, and what has to be beside it. */
function getTargetRecast() {
  return {
    input: './src/recast_bundle.ts',
    preserveSymlinks: true,
    output: {
      file: path.join(outDir, 'recast.js'),
      format: 'esm',
      sourcemap: false,
      inlineDynamicImports: true
    },
    plugins: [
      withoutInlinedModule(),
      nodeResolve(),
      swc({
        sourceMaps: false
      }),
      copy({
        targets: [
          {
            src: path.join(path.dirname(glueFile), 'recast-navigation.wasm.wasm').replace(/\\/g, '/'),
            dest: 'dist/recast'
          }
        ],
        hook: 'writeBundle'
      }),
      licenses()
    ]
  };
}

/**
 * The script of the workers that build nav meshes. It has the library in it: workers know no import
 * maps, and one file can be served from anywhere.
 */
function getTargetWorker() {
  return {
    input: './src/nav_worker.ts',
    preserveSymlinks: true,
    output: {
      file: path.join(outDir, 'nav_worker.js'),
      format: 'esm',
      sourcemap: false,
      inlineDynamicImports: true
    },
    plugins: [
      withoutInlinedModule(),
      nodeResolve(),
      swc({
        sourceMaps: false
      })
    ]
  };
}

function getTargetES6() {
  return {
    external: (id) => /@zephyr3d\//.test(id),
    input: './src/index.ts',
    preserveSymlinks: true,
    output: {
      dir: 'dist',
      preserveModules: true,
      preserveModulesRoot: 'src',
      format: 'esm',
      sourcemap: true,
      hoistTransitiveImports: false,
      paths: { [RECAST_BUNDLE_ID]: './recast/recast.js' }
    },
    treeshake: {
      moduleSideEffects: false,
      propertyReadSideEffects: false,
      tryCatchDeoptimization: false
    },
    plugins: [
      recastBundleExternal(),
      nodeResolve(),
      swc({
        sourceMaps: true,
        inlineSourcesContent: false
      })
    ]
  };
}

export default () => {
  return [getTargetES6(), getTargetRecast(), getTargetWorker(), getTargetDts()];
};
