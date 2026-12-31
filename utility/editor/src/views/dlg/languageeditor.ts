import type { Nullable } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import { MessageFormat } from '@zephyr3d/scene';
import { FilePicker } from '../../components/filepicker';
import { CustomInputTextFlags, customTextInput } from '../../components/textinput';
import { FontGlyph } from '../../core/fontglyph';
import { importLanguageCSV, writeLanguageCSV } from '../../core/services/languagecsv';
import type {
  LanguageEditSession,
  LanguageEntry,
  LanguageRow,
  LanguageTable
} from '../../core/services/languagesession';
import { countUntranslated, findLanguageIssues, getLanguageName } from '../../core/services/languagesession';
import { LanguageSessions } from '../../core/services/languagesessions';
import { ProjectService } from '../../core/services/project';
import { exportFile } from '../../helpers/downloader';
import { DlgMessage } from './messagedlg';
import { DlgOpenFile } from './openfiledlg';
import { DlgPromptName } from './promptnamedlg';
import { SessionDialog } from './sessiondialog';

/** Offered when adding a language, any other one can be typed */
const COMMON_LANGUAGES = 'en zh-CN zh-TW ja ko fr de es es-419 pt-BR it ru pl uk tr nl sv cs th vi id'.split(
  ' '
);

const KEY_WIDTH = 200;
const TEXT_WIDTH = 240;
const TEXT_LINES = 4;

const FONT_FILTER = 'Fonts (*.ttf;*.otf;*.woff;*.woff2)|*.ttf;*.otf;*.woff;*.woff2';
const TRANSLATION_HINT =
  'Values go between braces: {gold}. For numbers: {n, plural, one {# coin} other {# coins}}. For names: {who, select, girl {her} other {his}}';

const getError = (text: string) => {
  try {
    new MessageFormat(text);
    return '';
  } catch (err) {
    return err instanceof Error ? err.message : `${err}`;
  }
};

/** The language in the table as it is now, for another one may have been made of it by undoing something */
function findLanguage({ languages }: LanguageTable, name: string): LanguageEntry {
  const entry = languages.find(({ language }) => language === name);
  if (!entry) {
    throw new Error(`The language '${name}' is gone`);
  }
  return entry;
}

function findText({ rows }: LanguageTable, id: string): LanguageRow {
  const row = rows.find((row) => row.id === id);
  if (!row) {
    throw new Error('The text is gone');
  }
  return row;
}

/** Shows a text in one line */
const inOneLine = (text: string) => text.replace(/\s*\n\s*/g, ' \u21b5 ');

/** Edits the texts of the project in all languages */
export class DlgLanguageEditor extends SessionDialog<LanguageEditSession> {
  private static _open: Nullable<DlgLanguageEditor> = null;
  private readonly _filter: [string] = [''];
  private readonly _untranslated: [boolean] = [false];
  /** The language whose settings are shown when no text is selected */
  private _language = '';
  /** The key being typed, and the row it is for */
  private _key: { of: string; text: [string] } = { of: '', text: [''] };
  private _newLanguage: [string] = [''];
  /** Row to scroll to */
  private _reveal = '';
  /** The selected row, which stays in the list when it is edited so that the filter would hide it */
  private _kept = '';
  /** What is listed, null after something changed */
  private _rows: Nullable<LanguageRow[]> = null;
  /** What is wrong with texts, by key and language */
  private _issues: Nullable<Map<string, string>> = null;
  private _report: unknown = null;

  /** Shows the window, with a language selected by its file or a text by its key */
  static async editLanguages(path?: string, key?: string, width = 1200, height = 760) {
    const language = path ? (await LanguageSessions.openFile(path)).language : '';
    await this.showWindow(
      'Languages',
      [width, height],
      () => LanguageSessions.open(),
      (title, width, height, session) => new DlgLanguageEditor(title, width, height, session)
    );
    if (key) {
      this._open?.showText(key);
    } else if (language) {
      this._open?.showLanguage(language);
    }
  }

  private constructor(id: string, width: number, height: number, session: LanguageEditSession) {
    super(id, width, height, session, 'Languages');
    this._report = session.renameReport;
    this._language = session.table.languages[0]?.language ?? '';
    session.on('selection_changed', this.onSelectionChanged, this);
    session.on('replaced', this.refresh, this);
    DlgLanguageEditor._open = this;
  }
  override close(): void {
    this._session.off('selection_changed', this.onSelectionChanged, this);
    this._session.off('replaced', this.refresh, this);
    if (DlgLanguageEditor._open === this) {
      DlgLanguageEditor._open = null;
    }
    super.close();
  }
  private get table(): LanguageTable {
    return this._session.table;
  }
  private get row(): LanguageRow | null {
    const { selection } = this._session;
    return this.table.rows.find(({ id }) => id === selection) ?? null;
  }
  private refresh() {
    this._rows = null;
    this._issues = null;
  }
  private onSelectionChanged() {
    this._reveal = this._session.selection;
    this._kept = this._session.selection;
    this._rows = null;
  }
  protected override onSessionChanged() {
    super.onSessionChanged();
    this.refresh();
  }
  private showLanguage(language: string) {
    this._session.select('');
    this._language = language;
  }
  private showText(key: string) {
    const row = this._session.findRow(key);
    if (row) {
      this._filter[0] = '';
      this._untranslated[0] = false;
      this._rows = null;
      this._session.select(row.id);
      this._reveal = row.id;
    } else {
      this.run(Promise.reject(new Error(`There is no text '${key}'`)));
    }
  }

  // Operations

  private edit(desc: string, change: (table: LanguageTable) => Promise<unknown> | unknown) {
    this.commitPending();
    this.run(this._session.edit(desc, 'user', change));
  }
  protected override async save() {
    await super.save();
    const report = this._session.renameReport;
    if (report && report !== this._report && report.scripts.length > 0) {
      void DlgMessage.messageBox(
        'Languages',
        `Interfaces use the new keys now. These scripts have an old key in quotes and were not changed:\n\n${report.scripts.join('\n')}`,
        480
      );
    }
    this._report = report;
  }
  private async addText() {
    this.commitPending();
    const key = (await DlgPromptName.promptName('Add Text', 'Key', 'Such as menu.start', 360))?.trim();
    if (key) {
      const row = await this._session.edit(`Add ${key}`, 'user', () => this._session.addRow(key));
      this.showText(row.key);
    }
  }
  private removeText(row: LanguageRow) {
    const rows = this.getRows();
    const index = rows.indexOf(row);
    const next = rows[index + 1] ?? rows[index - 1];
    const { id, key } = row;
    this.edit(`Remove ${key}`, (table) => {
      table.rows = table.rows.filter((other) => other.id !== id);
    });
    this._session.select(next?.id ?? '');
  }
  private renameText({ id, key: old }: LanguageRow, key: string) {
    this.edit(`Rename ${old}`, (table) => {
      findText(table, id).key = key;
    });
    this._reveal = id;
  }
  private async addLanguage(language: string) {
    this.commitPending();
    await LanguageSessions.addLanguage(language);
    const { languages } = this.table;
    this.showLanguage(languages[languages.length - 1].language);
  }
  private async importCSV() {
    const [file] = await FilePicker.chooseFiles(false, '.csv');
    if (!file) {
      return;
    }
    const content = await file.text();
    this.commitPending();
    const { changed, added } = await this._session.edit('Import CSV', 'user', (table) =>
      importLanguageCSV(table, content, (key) => this._session.addRow(key))
    );
    void DlgMessage.messageBox('Import CSV', `${changed} texts are different now, ${added} keys are new.`);
  }
  private async exportCSV() {
    this.commitPending();
    await this._session.commit('Edit');
    const data = new TextEncoder().encode(writeLanguageCSV(this.table));
    await exportFile(data.buffer as ArrayBuffer, 'languages.csv');
  }
  private async chooseFile(title: string, filter: Nullable<string>) {
    const [file] = await DlgOpenFile.openFile(title, ProjectService.VFS, '/assets', filter, false, 700, 500);
    return file?.meta.path ?? '';
  }
  private async chooseFont(language: string) {
    const font = await this.chooseFile('Choose Font', FONT_FILTER);
    if (font) {
      this.edit('Change Font', (table) => {
        findLanguage(table, language).font = font;
      });
    }
  }
  private async addAsset(language: string) {
    const path = await this.chooseFile('File To Replace', null);
    const other = path && (await this.chooseFile(`File To Use Instead For ${language}`, null));
    if (other) {
      this.edit('Replace File', (table) => {
        findLanguage(table, language).assets[path] = other;
      });
    }
  }

  protected override onKeyDown(ev: KeyboardEvent): boolean {
    const { row } = this;
    const rows = this.getRows();
    const step = ev.key === 'ArrowUp' ? -1 : ev.key === 'ArrowDown' ? 1 : 0;
    if (step !== 0 && rows.length > 0) {
      const index = row ? rows.indexOf(row) + step : 0;
      this._session.select(rows[Math.min(Math.max(index, 0), rows.length - 1)].id);
      return true;
    }
    if (ev.key === 'Delete' && row) {
      this.removeText(row);
      return true;
    }
    if (ev.key === 'Escape' && row) {
      this._session.select('');
      return true;
    }
    return false;
  }

  // Drawing

  private getRows(): LanguageRow[] {
    if (!this._rows) {
      this._rows = this.table.rows
        .filter((row) => row.id === this._kept || this.isWanted(row))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
    return this._rows;
  }
  /** Whether the filter lets a row through */
  private isWanted({ key, texts }: LanguageRow) {
    const wanted = this._filter[0].trim().toLowerCase();
    return (
      (!wanted || [key, ...Object.values(texts)].some((text) => text.toLowerCase().includes(wanted))) &&
      (!this._untranslated[0] || this.table.languages.some(({ language }) => !texts[language]))
    );
  }
  private filterChanged() {
    const { row } = this;
    this._kept = row && this.isWanted(row) ? row.id : '';
    this._rows = null;
  }
  private getIssue(key: string, language: string) {
    this._issues ??= new Map(
      findLanguageIssues(this.table).map(({ key, language, message }) => [`${language}\n${key}`, message])
    );
    return this._issues.get(`${language}\n${key}`) ?? '';
  }

  protected override renderToolbar() {
    this.renderHistoryButtons();
    this.gap();
    if (ImGui.Button('Import CSV...')) {
      this.run(this.importCSV());
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Takes over the texts of a table from a translator. What it does not have stays.');
    }
    ImGui.SameLine();
    if (ImGui.Button('Export CSV...')) {
      this.run(this.exportCSV());
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Saves all texts as a table for spreadsheet programs and translation tools');
    }
  }
  protected override renderLeft() {
    const size = ImGui.GetFrameHeight();
    ImGui.AlignTextToFramePadding();
    ImGui.TextDisabled('Languages');
    ImGui.SameLine(ImGui.GetContentRegionAvail().x - size + ImGui.GetCursorPosX());
    if (this.button('plus', 'Add a language')) {
      this._newLanguage = [''];
      ImGui.OpenPopup('##AddLanguage');
    }
    this.renderAddPopup();
    ImGui.Separator();
    const { languages, rows } = this.table;
    if (languages.length === 0) {
      ImGui.TextWrapped('There is none yet. Add the one the game is written in first.');
    }
    const selected = this.row ? '' : this._language;
    languages.forEach((entry, i) => {
      const { language } = entry;
      const missing = countUntranslated(this.table, language);
      const label = `${entry.name || getLanguageName(language)} (${language})`;
      if (ImGui.Selectable(`${label}##${language}`, language === selected)) {
        this.showLanguage(language);
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip(`${entry.file}\n${rows.length - missing} of ${rows.length} texts`);
      }
      const state = i === 0 ? 'default' : missing > 0 ? `${missing} missing` : 'complete';
      ImGui.Indent();
      ImGui.TextDisabled(state);
      ImGui.Unindent();
    });
  }
  private renderAddPopup() {
    if (!ImGui.BeginPopup('##AddLanguage')) {
      return;
    }
    const add = (language: string) => {
      this.run(this.addLanguage(language));
      ImGui.CloseCurrentPopup();
    };
    const known = new Set(this.table.languages.map(({ language }) => language));
    const flags = CustomInputTextFlags.EnterReturnsTrue;
    const isEntered = customTextInput('##NewLanguage', this._newLanguage, 'en, pt-BR, zh-CN...', flags, 180);
    ImGui.SameLine();
    if ((ImGui.Button('Add') || isEntered) && this._newLanguage[0].trim()) {
      add(this._newLanguage[0]);
    }
    ImGui.Separator();
    for (const language of COMMON_LANGUAGES.filter((language) => !known.has(language))) {
      if (ImGui.MenuItem(`${getLanguageName(language)}##${language}`, language)) {
        add(language);
      }
    }
    ImGui.EndPopup();
  }
  protected override renderView() {
    const { FramePadding: padding, ItemSpacing: spacing } = ImGui.GetStyle();
    const [check, add] = ['Untranslated', 'Add Text...'];
    // The box of the check and the space between it and its name count as well
    const rest =
      ImGui.CalcTextSize(check).x +
      ImGui.CalcTextSize(add).x +
      ImGui.GetFrameHeight() +
      padding.x * 3 +
      spacing.x * 3;
    const width = Math.min(Math.max(ImGui.GetContentRegionAvail().x - rest, 80), 260);
    if (customTextInput('##LanguageFilter', this._filter, 'Find a key or a text', 0, width)) {
      this.filterChanged();
    }
    ImGui.SameLine();
    if (ImGui.Checkbox(check, this._untranslated)) {
      this.filterChanged();
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Only texts that one of the languages does not have');
    }
    ImGui.SameLine();
    if (ImGui.Button(add)) {
      this.run(this.addText());
    }
    this.renderTable();
  }
  private renderTable() {
    const { languages } = this.table;
    const rows = this.getRows();
    const flags =
      ImGui.TableFlags.Resizable |
      ImGui.TableFlags.RowBg |
      ImGui.TableFlags.BordersInnerV |
      ImGui.TableFlags.ScrollX |
      ImGui.TableFlags.ScrollY;
    // The names of tables keep the widths of their columns, which are others when there are other languages
    const id = `##LanguageTable${languages.map(({ language }) => language).join()}`;
    if (!ImGui.BeginTable(id, languages.length + 1, flags, ImGui.GetContentRegionAvail())) {
      return;
    }
    ImGui.TableSetupScrollFreeze(1, 1);
    ImGui.TableSetupColumn('Key', ImGui.TableColumnFlags.WidthFixed, KEY_WIDTH);
    for (const { language } of languages) {
      ImGui.TableSetupColumn(language, ImGui.TableColumnFlags.WidthFixed, TEXT_WIDTH);
    }
    ImGui.TableHeadersRow();
    const height = ImGui.GetTextLineHeightWithSpacing();
    if (this._reveal) {
      const index = rows.findIndex(({ id }) => id === this._reveal);
      const top = index * height;
      const view = ImGui.GetWindowHeight() - height * 2;
      if (index >= 0 && (top < ImGui.GetScrollY() || top > ImGui.GetScrollY() + view - height)) {
        ImGui.SetScrollY(Math.max(0, top - view / 2));
      }
      this._reveal = '';
    }
    // Only the rows that are seen, for there may be thousands
    const first = Math.max(0, Math.floor(ImGui.GetScrollY() / height) - 1);
    const last = Math.min(rows.length, first + Math.ceil(ImGui.GetWindowHeight() / height) + 2);
    const skip = (count: number) => {
      if (count > 0) {
        ImGui.TableNextRow(0, count * height);
      }
    };
    skip(first);
    for (const row of rows.slice(first, last)) {
      this.renderRow(row, languages, height);
    }
    skip(rows.length - last);
    ImGui.EndTable();
  }
  private renderRow(row: LanguageRow, languages: readonly LanguageEntry[], height: number) {
    ImGui.TableNextRow(0, height);
    ImGui.TableNextColumn();
    const isSelected = row.id === this._session.selection;
    const flags = ImGui.SelectableFlags.SpanAllColumns;
    if (ImGui.Selectable(`${row.key}##${row.id}`, isSelected, flags)) {
      this.commitPending();
      this._session.select(row.id);
      this._reveal = '';
    }
    for (const { language } of languages) {
      ImGui.TableNextColumn();
      const text = row.texts[language];
      const issue = text ? this.getIssue(row.key, language) : '';
      if (issue) {
        ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.75, 0.3, 1));
        ImGui.Text(inOneLine(text));
        ImGui.PopStyleColor();
      } else if (text) {
        ImGui.Text(inOneLine(text));
      } else {
        ImGui.TextDisabled('-');
      }
      if (text && ImGui.IsItemHovered()) {
        ImGui.SetTooltip(issue ? `${text}\n\n${issue}` : text);
      }
    }
  }

  protected override renderRight() {
    const { row } = this;
    if (row) {
      this.renderText(row);
      return;
    }
    const { languages } = this.table;
    const entry = languages.find(({ language }) => language === this._language) ?? languages[0];
    if (entry) {
      this.renderLanguage(entry, entry === languages[0]);
    }
  }
  private renderText(row: LanguageRow) {
    if (this._key.of !== `${row.id}\n${row.key}`) {
      this._key = { of: `${row.id}\n${row.key}`, text: [row.key] };
    }
    const key = this._key.text[0].trim();
    const isRenamed = key !== '' && key !== row.key;
    const size = ImGui.GetFrameHeight() + ImGui.GetStyle().ItemSpacing.x;
    const width = ImGui.GetContentRegionAvail().x - size * (isRenamed ? 2 : 1);
    const flags = CustomInputTextFlags.EnterReturnsTrue;
    const isEntered = customTextInput('##LanguageKey', this._key.text, 'Key', flags, width);
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('What interfaces and scripts call this text');
    }
    ImGui.SameLine();
    if (isRenamed) {
      const isClicked = this.button(
        'ok',
        'Rename it (Enter). Interfaces follow when the languages are saved.'
      );
      if (isClicked || isEntered) {
        this.renameText(row, key);
      }
      ImGui.SameLine();
    }
    if (this.button('trash-empty', 'Remove this text from all languages (Del)')) {
      this.removeText(row);
      return;
    }
    if (ImGui.BeginChild('##LanguageTexts', new ImGui.ImVec2(0, 0), false)) {
      const height = ImGui.GetTextLineHeight() * TEXT_LINES + ImGui.GetStyle().FramePadding.y * 2;
      for (const { language, name } of this.table.languages) {
        const text: [string] = [row.texts[language] ?? ''];
        ImGui.TextDisabled(`${name || getLanguageName(language)} (${language})`);
        if (ImGui.IsItemHovered()) {
          ImGui.SetTooltip(TRANSLATION_HINT);
        }
        const label = `##${row.id}/${language}`;
        const available = ImGui.GetContentRegionAvail().x;
        if (customTextInput(label, text, '', CustomInputTextFlags.Multiline, available, height)) {
          if (text[0]) {
            row.texts[language] = text[0];
          } else {
            delete row.texts[language];
          }
          this._issues = null;
          this.changed(`Change ${row.key}`, true);
        }
        const issue = text[0] ? getError(text[0]) || this.getIssue(row.key, language) : '';
        if (issue) {
          ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.5, 0.4, 1));
          ImGui.TextWrapped(issue);
          ImGui.PopStyleColor();
        }
      }
    }
    ImGui.EndChild();
  }
  private renderLanguage(entry: LanguageEntry, isDefault: boolean) {
    const { language } = entry;
    ImGui.Text(`${getLanguageName(language, 'en')} (${language})`);
    ImGui.TextDisabled(entry.file);
    ImGui.Separator();
    const field = (
      key: 'name' | 'font' | 'fontFamily',
      label: string,
      placeholder: string,
      tooltip: string,
      right = 0
    ) => {
      ImGui.TextDisabled(label);
      const value: [string] = [entry[key]];
      const width = ImGui.GetContentRegionAvail().x - right;
      if (customTextInput(`##${language}/${key}`, value, placeholder, 0, width)) {
        entry[key] = value[0];
        this.changed(`Change ${label}`, true);
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip(tooltip);
      }
    };
    field(
      'name',
      'Name',
      getLanguageName(language),
      'What the game calls it where players choose a language'
    );
    const size = ImGui.GetFrameHeight() + ImGui.GetStyle().ItemSpacing.x;
    field(
      'font',
      'Font',
      'None',
      'Font file for characters that the fonts of the interfaces do not have',
      size
    );
    ImGui.SameLine();
    if (this.button('folder-open-empty', 'Choose a font file')) {
      this.run(this.chooseFont(language));
    }
    field(
      'fontFamily',
      'Font Family',
      'None',
      'Fonts of the system for them, such as Yu Gothic, Hiragino Sans for Japanese'
    );
    this.renderAssets(entry);
    ImGui.Separator();
    if (isDefault) {
      ImGui.PushStyleColor(ImGui.Col.Text, ImGui.GetStyle().Colors[ImGui.Col.TextDisabled]);
      ImGui.TextWrapped('The default: what another language does not have is shown in this one.');
      ImGui.PopStyleColor();
    } else if (ImGui.Button('Make it the default')) {
      this.edit(`Make ${language} the Default`, (table) => {
        const first = findLanguage(table, language);
        table.languages = [first, ...table.languages.filter((other) => other !== first)];
      });
    }
    if (ImGui.Button('Remove from the project')) {
      this.edit(`Remove ${language}`, () => this._session.removeLanguage(language));
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(`${entry.file} is not deleted`);
    }
  }
  /** The files that are different in a language */
  private renderAssets(entry: LanguageEntry) {
    const size = ImGui.GetFrameHeight();
    ImGui.AlignTextToFramePadding();
    ImGui.TextDisabled('Other files');
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'Images, image atlases, fonts, sounds of controls and interfaces that are different in this language, such as a logo with something written on it'
      );
    }
    ImGui.SameLine(ImGui.GetContentRegionAvail().x - size + ImGui.GetCursorPosX());
    if (this.button('plus', 'Use another file in this language')) {
      this.run(this.addAsset(entry.language));
    }
    for (const [path, other] of Object.entries(entry.assets)) {
      ImGui.PushID(path);
      ImGui.TextWrapped(path);
      const width = ImGui.GetContentRegionAvail().x - size - ImGui.GetStyle().ItemSpacing.x;
      const value: [string] = [other];
      if (customTextInput('##other', value, 'File to use instead', 0, width)) {
        entry.assets[path] = value[0];
        this.changed('Replace File', true);
      }
      ImGui.SameLine();
      if (this.button('cancel', 'Use the same file as the other languages')) {
        this.edit('Remove File', (table) => delete findLanguage(table, entry.language).assets[path]);
      }
      ImGui.PopID();
    }
  }
  private button(glyph: string, tooltip: string) {
    const size = ImGui.GetFrameHeight();
    const clicked = ImGui.Button(`${FontGlyph.glyphs[glyph]}##${tooltip}`, new ImGui.ImVec2(size, 0));
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(tooltip);
    }
    return clicked;
  }
  protected override getStatus() {
    const { rows, languages } = this.table;
    const issues = this._issues?.size ?? 0;
    return [`${rows.length} texts in ${languages.length} languages`, issues > 0 ? `${issues} to look at` : '']
      .filter((part) => !!part)
      .join(', ');
  }
}
