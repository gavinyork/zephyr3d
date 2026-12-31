const ts = require('typescript');
const { pathToFileURL } = require('node:url');

/** Turns ES modules of a dependency into the CommonJS modules jest loads. */
module.exports = {
  process(source, file) {
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: file.replace(/\.mjs$/, '.js')
    });
    const url = JSON.stringify(pathToFileURL(file).href);
    return { code: outputText.replace(/\bimport\.meta\.url\b/g, url) };
  }
};
