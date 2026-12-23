/**
 * Bundles the English guides (apps/doc/web/en) into dist/assistant/zephyr-guides.json, which the
 * MCP docs_*_guide tools read when the documentation sources are not next to the editor.
 */
const fs = require('fs/promises');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const docsRoot = path.resolve(projectRoot, '..', '..', 'apps', 'doc', 'web', 'en');
const outputDir = path.join(projectRoot, 'dist', 'assistant');
const outputPath = path.join(outputDir, 'zephyr-guides.json');

async function collectGuides(dir, guides) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    // Underscored files are leftovers of an earlier site generator, not guides
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectGuides(fullPath, guides);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      const content = (await fs.readFile(fullPath, 'utf8')).replace(/\r\n/g, '\n');
      guides.push({ path: path.relative(docsRoot, fullPath).replace(/\\/g, '/'), content });
    }
  }
  return guides;
}

async function main() {
  const guides = await collectGuides(docsRoot, []);
  if (guides.length === 0) {
    throw new Error(`No guides found under ${docsRoot}`);
  }
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(outputPath, JSON.stringify({ version: 1, language: 'en', guides }), 'utf8');
  console.log(`Bundled ${guides.length} guides into ${path.relative(projectRoot, outputPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
