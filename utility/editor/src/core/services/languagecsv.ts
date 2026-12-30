import { canonicalizeLanguage } from '@zephyr3d/scene';
import type { LanguageTable } from './languagesession';

/** Tells spreadsheet programs that it is UTF-8 */
const BYTE_ORDER_MARK = '\ufeff';

/** Writes the texts as a table for translators: a column for the keys, and one for each language */
export function writeLanguageCSV({ languages, rows }: LanguageTable): string {
  const names = languages.map(({ language }) => language);
  const lines = [
    ['key', ...names],
    ...rows.map(({ key, texts }) => [key, ...names.map((name) => texts[name] ?? '')])
  ];
  const text = lines.map((cells) => cells.map(writeCell).join(',')).join('\r\n');
  return `${BYTE_ORDER_MARK}${text}\r\n`;
}

function writeCell(text: string) {
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Reads the texts a spreadsheet has.
 *
 * @returns By key, and then by language. Cells that are empty are left out.
 * @throws If it is not a table with a key column and languages
 */
export function readLanguageCSV(content: string): Map<string, Record<string, string>> {
  const [head, ...lines] = parseCSV(content);
  if (head?.[0]?.trim().toLowerCase() !== 'key' || head.length < 2) {
    throw new Error("The first line has to be 'key' and then the languages, such as key,en,zh-CN");
  }
  const languages = head.slice(1).map((name) => name.trim() && canonicalizeLanguage(name.trim()));
  const result: Map<string, Record<string, string>> = new Map();
  for (const [first, ...cells] of lines) {
    const key = first.trim();
    if (!key) {
      continue;
    }
    if (result.has(key)) {
      throw new Error(`There are two lines for '${key}'`);
    }
    const texts: Record<string, string> = {};
    languages.forEach((language, i) => {
      if (language && cells[i]) {
        texts[language] = cells[i];
      }
    });
    result.set(key, texts);
  }
  return result;
}

/**
 * Puts the texts of a spreadsheet into the table. What it does not have stays as it is.
 *
 * @returns How many texts are different now, and how many keys are new
 * @throws If it has a language the table does not have
 */
export function importLanguageCSV(
  table: LanguageTable,
  content: string,
  addRow: (key: string) => { texts: Record<string, string> }
) {
  const known = new Set(table.languages.map(({ language }) => language));
  const imported = readLanguageCSV(content);
  const rows = new Map(table.rows.map((row) => [row.key, row]));
  let changed = 0;
  let added = 0;
  for (const [key, texts] of imported) {
    const unknown = Object.keys(texts).find((language) => !known.has(language));
    if (unknown) {
      throw new Error(`The project does not have the language '${unknown}'; add it first`);
    }
    let row = rows.get(key) as { texts: Record<string, string> } | undefined;
    if (!row && Object.keys(texts).length > 0) {
      row = addRow(key);
      added++;
    }
    for (const [language, text] of Object.entries(texts)) {
      if (row!.texts[language] !== text) {
        row!.texts[language] = text;
        changed++;
      }
    }
  }
  return { changed, added };
}

/** Lines of cells, which may be in quotes with line breaks, commas and doubled quotes in them */
function parseCSV(content: string): string[][] {
  const text = content.startsWith(BYTE_ORDER_MARK) ? content.slice(1) : content;
  // Some countries separate the cells with semicolons, for the comma is in their numbers
  const [firstLine] = text.split(/\r?\n/, 1);
  const separator =
    [',', ';', '\t'].find((mark) => /^"?key"?/i.test(firstLine) && firstLine.includes(mark)) ?? ',';
  const lines: string[][] = [];
  let cells: string[] = [];
  let cell = '';
  let isQuoted = false;
  const endCell = () => {
    cells.push(cell);
    cell = '';
  };
  const endLine = () => {
    endCell();
    if (cells.some((item) => item !== '')) {
      lines.push(cells);
    }
    cells = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (isQuoted) {
      if (c !== '"') {
        cell += c;
      } else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        isQuoted = false;
      }
    } else if (c === '"' && cell === '') {
      isQuoted = true;
    } else if (c === separator) {
      endCell();
    } else if (c === '\n') {
      endLine();
    } else if (c !== '\r' || text[i + 1] !== '\n') {
      cell += c;
    }
  }
  endLine();
  return lines;
}
