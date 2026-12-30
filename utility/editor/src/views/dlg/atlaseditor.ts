import { PathUtils } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import type { ImageAtlasData, ImageAtlasMargins, ImageAtlasRegionData } from '@zephyr3d/scene';
import { ImageAtlasRegion } from '@zephyr3d/scene';
import { drawCheckerboard, drawNineSlice, drawRegion } from '../../components/atlasdraw';
import { AtlasView } from '../../components/atlasview';
import { ATLAS_REGION_PAYLOAD } from '../../components/regionpicker';
import { customTextInput } from '../../components/textinput';
import { currentAssetPath } from '../../core/services/assetfiles';
import { DEFAULT_PACK_OPTIONS, isAtlasImagePath } from '../../core/services/atlasimages';
import type { AtlasRect } from '../../core/services/atlasregions';
import {
  addSlices,
  findRegion,
  getRegionSize,
  limitBorder,
  limitRect,
  scaleRegions,
  shrinkRect,
  sliceGrid,
  sliceIslands
} from '../../core/services/atlasregions';
import type { AtlasEditSession } from '../../core/services/atlassession';
import {
  AtlasSessions,
  importFrames,
  packAtlas,
  readFrameListFile,
  useImage
} from '../../core/services/atlassessions';
import { ProjectService } from '../../core/services/project';
import { DlgOpenFile } from './openfiledlg';
import { DlgOpenFolder } from './openfolderdlg';
import { SessionDialog } from './sessiondialog';

const NUDGE: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
};

const IMAGE_FILTER = 'Images (*.png;*.jpg;*.jpeg;*.webp)|*.png;*.jpg;*.jpeg;*.webp';
const THUMBNAIL_SIZE = 28;
const PREVIEW_HEIGHT = 130;
const MAX_SIZES = [256, 512, 1024, 2048, 4096, 8192];

const SLICE_MODES = ['By cell size', 'By number of cells', 'By transparent space'] as const;

/** Edits an image atlas */
export class DlgAtlasEditor extends SessionDialog<AtlasEditSession> {
  private readonly _view: AtlasView;
  private readonly _filter: [string] = [''];
  /** The name being typed, and the region it is for */
  private _name: { of: string; text: [string] } = { of: '', text: [''] };
  /** Region to scroll to in the list */
  private _reveal = '';
  private _busy = '';
  private _sliceMode = 0;
  private readonly _cell: [number, number] = [32, 32];
  private readonly _count: [number, number] = [4, 4];
  private readonly _margin: [number, number] = [0, 0];
  private readonly _spacing: [number, number] = [0, 0];
  private readonly _alpha: [number] = [0];
  private readonly _minSize: [number] = [4];
  private readonly _prefix: [string] = [''];
  private readonly _skipEmpty: [boolean] = [true];
  private readonly _replace: [boolean] = [true];
  private _slices: { key: string; rects: AtlasRect[]; error: string } = { key: '', rects: [], error: '' };

  /** Shows the window for a file. The file is loaded if it is not being edited already. */
  static async editAtlas(path: string, width = 1200, height = 760) {
    await this.showWindow(
      path,
      [width, height],
      (path) => AtlasSessions.open(path),
      (title, width, height, session) => new DlgAtlasEditor(title, width, height, session)
    );
  }

  private constructor(id: string, width: number, height: number, session: AtlasEditSession) {
    super(id, width, height, session, 'Image Atlas');
    this._view = new AtlasView(session, (paths) => this.run(this.dropAssets(paths)));
    this._prefix[0] = `${PathUtils.basename(session.path).replace(/\.\w+$/, '')}_`;
    session.on('selection_changed', this.onSelectionChanged, this);
  }
  override close(): void {
    this._session.off('selection_changed', this.onSelectionChanged, this);
    this._view.dispose();
    super.close();
  }
  private onSelectionChanged() {
    const { selection } = this._session;
    this._reveal = selection[selection.length - 1] ?? '';
  }
  private get selected(): ImageAtlasRegionData[] {
    const names = new Set(this._session.selection);
    return this._session.data.regions.filter(({ name }) => names.has(name));
  }

  // Operations

  private edit(desc: string, change: (data: ImageAtlasData) => Promise<unknown> | unknown) {
    this.commitPending();
    this.run(this._session.edit(desc, 'user', change));
  }
  /** Changes something that takes a while */
  private async work(text: string, desc: string, change: (data: ImageAtlasData) => Promise<unknown>) {
    this.commitPending();
    this._busy = text;
    try {
      await this._session.edit(desc, 'user', change);
      this._view.fit();
    } finally {
      this._busy = '';
    }
  }
  /** An image is used as it is; directories, and images of an atlas that is packed, are packed */
  private async dropAssets(paths: readonly string[]) {
    const { data } = this._session;
    const list = paths.find((path) => /\.json$/i.test(path));
    if (list) {
      await this.importList(list);
      return;
    }
    const stats = await Promise.all(paths.map((path) => ProjectService.VFS.stat(path)));
    const sources = paths.filter((path, i) => stats[i].isDirectory || isAtlasImagePath(path));
    if (sources.length === 0) {
      throw new Error('Drop PNG, JPEG or WebP images here, a directory of them, or a TexturePacker file');
    }
    if (!data.pack && sources.length === 1 && !stats[paths.indexOf(sources[0])].isDirectory) {
      await this.work('Loading the image...', 'Use Image', () => useImage(this._session, sources[0]));
    } else {
      await this.addSources(sources);
    }
  }
  private async addSources(paths: readonly string[]) {
    const { pack } = this._session.data;
    const sources = [...new Set([...(pack?.sources ?? []), ...paths].map((path) => currentAssetPath(path)))];
    await this.pack({ ...(pack ?? DEFAULT_PACK_OPTIONS), sources });
  }
  private pack(settings: NonNullable<ImageAtlasData['pack']>) {
    return this.work('Packing the images...', 'Pack Images', () => packAtlas(this._session, settings));
  }
  private async importList(path: string) {
    const list = await readFrameListFile(path);
    await this.work('Reading the regions...', 'Import Regions', () => importFrames(this._session, list));
  }
  private async chooseImage() {
    const [file] = await DlgOpenFile.openFile(
      'Choose Image',
      ProjectService.VFS,
      '/assets',
      IMAGE_FILTER,
      false,
      700,
      500
    );
    if (file) {
      await this.work('Loading the image...', 'Use Image', () => useImage(this._session, file.meta.path));
    }
  }
  private async chooseDirectories() {
    const folders = await DlgOpenFolder.openFolder(
      'Choose Directories Of Images',
      ProjectService.VFS,
      '/assets',
      true,
      700,
      500
    );
    if (folders?.length > 0) {
      await this.addSources(folders.map(({ path }) => path));
    }
  }
  private async chooseList() {
    const [file] = await DlgOpenFile.openFile(
      'Import TexturePacker File',
      ProjectService.VFS,
      '/assets',
      'TexturePacker (*.json)|*.json',
      false,
      700,
      500
    );
    if (file) {
      await this.importList(file.meta.path);
    }
  }
  private deleteSelected() {
    const names = new Set(this._session.selection);
    if (names.size > 0 && !this._view.locked) {
      this.edit(names.size > 1 ? 'Delete Regions' : 'Delete Region', (data) => {
        data.regions = data.regions.filter(({ name }) => !names.has(name));
      });
    }
  }
  private shrinkSelected() {
    const { pixels } = this._view;
    const names = new Set(this._session.selection);
    if (pixels) {
      this.edit('Shrink To Content', (data) => {
        for (const region of data.regions.filter(({ name }) => names.has(name))) {
          region.rect = shrinkRect(pixels, region.rect) ?? region.rect;
          limitBorder(region);
        }
      });
    }
  }

  protected override onKeyDown(ev: KeyboardEvent): boolean {
    const session = this._session;
    if (ev.ctrlKey || ev.metaKey) {
      if (ev.key.toLowerCase() === 'a') {
        session.select(session.data.regions.map(({ name }) => name));
        return true;
      }
      return false;
    }
    switch (ev.key) {
      case 'Delete':
      case 'Backspace':
        this.deleteSelected();
        return true;
      case 'Escape':
        if (!this._view.cancelDrag()) {
          session.select([]);
        }
        return true;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown': {
        const step = ev.shiftKey ? 10 : 1;
        const [x, y] = NUDGE[ev.key];
        if (this._view.nudge(x * step, y * step)) {
          this._holding = true;
          this.changed('Move Region');
        }
        return true;
      }
      case 'f':
      case 'F':
        this._view.fit();
        return true;
      default:
        return false;
    }
  }
  protected override onKeyUp(ev: KeyboardEvent): boolean {
    if (this._holding && ev.key in NUDGE) {
      this._holding = false;
      this.commitPending();
      return true;
    }
    return false;
  }

  // Drawing

  protected override renderToolbar() {
    this._view.update();
    this.renderHistoryButtons();
    this.gap();
    this.renderZoomButtons(this._view, 'Show the whole image');
    this.gap();
    if (this._busy) {
      ImGui.AlignTextToFramePadding();
      ImGui.TextDisabled(this._busy);
    } else {
      ImGui.NewLine();
    }
    this.renderNotices();
  }
  private renderNotices() {
    const { data, sourcesChanged } = this._session;
    const { pixels, error } = this._view;
    if (sourcesChanged && data.pack && !this._busy) {
      this.warning('Images this atlas is packed from were changed.');
      if (ImGui.Button('Pack again')) {
        this.run(this.pack(data.pack));
      }
    }
    if (error) {
      this.warning(error);
      ImGui.NewLine();
    } else if (pixels && (pixels.width !== data.size[0] || pixels.height !== data.size[1]) && !this._busy) {
      const { width, height } = pixels;
      this.warning(`The image is ${width} x ${height} now, the regions are for ${data.size.join(' x ')}.`);
      if (ImGui.Button('Scale the regions')) {
        this.edit('Scale Regions', (data) => scaleRegions(data, width, height));
      }
      ImGui.SameLine();
      if (ImGui.Button('Leave them as they are')) {
        this.edit('Change Image Size', (data) => {
          data.size = [width, height];
          data.regions.forEach((region) => {
            region.rect = limitRect(data, region.rect);
            limitBorder(region);
          });
        });
      }
    }
  }
  protected override renderPopups() {
    this._view.preview = [];
  }
  protected override getStatus() {
    const { data, selection } = this._session;
    const pixel = this._view.hoveredPixel;
    return [
      data.image ? `${data.size.join(' x ')}` : '',
      `${data.regions.length} regions`,
      selection.length > 1 ? `${selection.length} selected` : '',
      pixel ? `${pixel.x}, ${pixel.y}` : ''
    ]
      .filter((part) => !!part)
      .join('    ');
  }

  protected override renderView() {
    if (this._session.data.image) {
      this._view.render();
      return;
    }
    const available = ImGui.GetContentRegionAvail();
    const start = ImGui.GetCursorPos();
    ImGui.InvisibleButton('##AtlasDrop', available, ImGui.ButtonFlags.MouseButtonMiddle);
    if (ImGui.BeginDragDropTarget()) {
      const items = ImGui.AcceptDragDropPayload('ASSET')?.Data;
      if (Array.isArray(items)) {
        this.run(this.dropAssets((items as { path: string }[]).map(({ path }) => path)));
      }
      ImGui.EndDragDropTarget();
    }
    ImGui.SetItemAllowOverlap();
    const width = 320;
    const x = start.x + Math.max(0, (available.x - width) / 2);
    let y = start.y + Math.max(0, available.y / 2 - 110);
    const line = (render: () => void) => {
      ImGui.SetCursorPos(new ImGui.ImVec2(x, y));
      render();
      y += ImGui.GetFrameHeightWithSpacing();
    };
    const size = new ImGui.ImVec2(width, 0);
    line(() => ImGui.TextDisabled('Make regions of an image that has several pictures in it'));
    line(() => ImGui.Button('Choose an image...', size) && this.run(this.chooseImage()));
    line(() => ImGui.TextDisabled('Or put single images together into one'));
    line(() => ImGui.Button('Choose directories...', size) && this.run(this.chooseDirectories()));
    line(() => ImGui.TextDisabled('Or take over what another tool has made'));
    line(() => ImGui.Button('Import a TexturePacker file...', size) && this.run(this.chooseList()));
    line(() => ImGui.TextDisabled('All of these can also be dropped here from the content browser.'));
  }

  protected override renderLeft() {
    const { data, selection } = this._session;
    customTextInput('##RegionFilter', this._filter, 'Filter', 0, ImGui.GetContentRegionAvail().x);
    const words = this._filter[0].toLowerCase().split(/\s+/);
    const shown = data.regions.filter(({ name }) => words.every((word) => name.toLowerCase().includes(word)));
    const selected = new Set(selection);
    if (ImGui.BeginChild('##AtlasRegions', new ImGui.ImVec2(0, 0), false)) {
      const rowHeight = THUMBNAIL_SIZE + ImGui.GetStyle().ItemSpacing.y;
      const height = ImGui.GetWindowHeight();
      if (this._reveal) {
        const index = shown.findIndex(({ name }) => name === this._reveal);
        const top = index * rowHeight;
        if (index >= 0 && (top < ImGui.GetScrollY() || top + rowHeight > ImGui.GetScrollY() + height)) {
          ImGui.SetScrollY(Math.max(0, top - height / 2));
        }
        this._reveal = '';
      }
      const start = ImGui.GetCursorPos();
      // Only the rows that are seen
      const first = Math.max(0, Math.floor(ImGui.GetScrollY() / rowHeight));
      const last = Math.min(shown.length, first + Math.ceil(height / rowHeight) + 1);
      for (let i = first; i < last; i++) {
        ImGui.SetCursorPos(new ImGui.ImVec2(start.x, start.y + i * rowHeight));
        this.renderRow(shown, i, selected.has(shown[i].name));
      }
      ImGui.SetCursorPos(new ImGui.ImVec2(start.x, start.y + shown.length * rowHeight));
      ImGui.Dummy(new ImGui.ImVec2(1, 1));
    }
    ImGui.EndChild();
  }
  private renderRow(shown: readonly ImageAtlasRegionData[], index: number, isSelected: boolean) {
    const session = this._session;
    const region = shown[index];
    const { name } = region;
    const flags = ImGui.SelectableFlags.AllowDoubleClick;
    const clicked = ImGui.Selectable(`##${name}`, isSelected, flags, new ImGui.ImVec2(0, THUMBNAIL_SIZE));
    const min = ImGui.GetItemRectMin();
    if (clicked) {
      const io = ImGui.GetIO();
      const { selection } = session;
      const anchor = shown.findIndex((other) => other.name === selection[0]);
      if (io.KeyShift && anchor >= 0) {
        const range = shown.slice(Math.min(anchor, index), Math.max(anchor, index) + 1);
        const names = range.map((other) => other.name);
        // What it began with stays the first
        session.select([selection[0], ...names]);
      } else if (io.KeyCtrl) {
        session.select(isSelected ? selection.filter((other) => other !== name) : [...selection, name]);
      } else {
        session.select([name]);
      }
      if (ImGui.IsMouseDoubleClicked(ImGui.MouseButton.Left)) {
        this._view.reveal(name);
      }
    }
    if (ImGui.IsItemHovered() && !ImGui.GetIO().MouseDown[0]) {
      ImGui.SetTooltip(`${name}\n${getRegionSize(region).join(' x ')}\nDrag it into a user interface`);
    }
    if (ImGui.BeginDragDropSource()) {
      ImGui.SetDragDropPayload(ATLAS_REGION_PAYLOAD, { path: session.path, name });
      ImGui.Text(name);
      ImGui.EndDragDropSource();
    }
    const drawList = ImGui.GetWindowDrawList();
    const { texture } = this._view;
    const box = { x: min.x + 2, y: min.y, width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE };
    if (texture) {
      drawCheckerboard(drawList, box, 7);
      drawRegion(drawList, texture, this.toRegion(region), box);
    }
    drawList.AddText(
      new ImGui.ImVec2(min.x + THUMBNAIL_SIZE + 8, min.y + (THUMBNAIL_SIZE - ImGui.GetTextLineHeight()) / 2),
      ImGui.GetColorU32(ImGui.Col.Text),
      name
    );
  }
  private toRegion(region: ImageAtlasRegionData) {
    const [width, height] = this._session.data.size;
    return new ImageAtlasRegion(region, Math.max(1, width), Math.max(1, height));
  }

  protected override renderRight() {
    const { selected } = this;
    if (ImGui.BeginChild('##AtlasProperties', new ImGui.ImVec2(0, 0), false)) {
      if (selected.length > 0) {
        this.renderRegion(selected);
      } else {
        this.renderImage();
        if (this._session.data.image && !this._view.locked) {
          this.renderSlicing();
        }
        this.renderPacking();
      }
    }
    ImGui.EndChild();
  }
  /** A label with the rest of the line for what is after it */
  private label(text: string, tooltip = '') {
    ImGui.AlignTextToFramePadding();
    ImGui.Text(text);
    if (tooltip && ImGui.IsItemHovered()) {
      ImGui.SetTooltip(tooltip);
    }
    ImGui.SameLine(90);
    ImGui.SetNextItemWidth(ImGui.GetContentRegionAvail().x);
  }

  private renderRegion(regions: readonly ImageAtlasRegionData[]) {
    const [region] = regions;
    const { locked } = this._view;
    if (regions.length > 1) {
      ImGui.Text(`${regions.length} regions`);
      ImGui.TextDisabled(`Showing ${region.name}, changing all of them`);
    } else {
      this.renderName(region, locked);
    }
    ImGui.Separator();
    if (regions.length === 1) {
      const rect: AtlasRect = [...region.rect];
      this.label('Rectangle', 'Left, top, width and height in pixels of the image');
      if (locked) {
        ImGui.TextDisabled(rect.join(', '));
      } else if (ImGui.DragInt4('##rect', rect, 0.2)) {
        region.rect = limitRect(this._session.data, rect);
        limitBorder(region);
        this.changed('Change Rectangle');
      }
      if (region.trim) {
        this.label('Cut off', 'Transparent edges that are not in the image: left, top, right, bottom');
        ImGui.TextDisabled(region.trim.join(', '));
      }
    }
    const border: ImageAtlasMargins = [...(region.border ?? ([0, 0, 0, 0] as ImageAtlasMargins))];
    this.label(
      'Borders',
      'How far the sides reach in that keep their width when the picture is stretched: left, top, right, bottom'
    );
    if (ImGui.DragInt4('##border', border, 0.1, 0, 4096)) {
      for (const each of regions) {
        each.border = [...border];
        limitBorder(each);
      }
      this.changed('Change Borders');
    }
    const pivot: [number, number] = [...(region.pivot ?? ([0.5, 0.5] as [number, number]))];
    this.label('Pivot', 'Point the picture is placed by in 2D scenes: 0, 0 is its top left corner');
    if (ImGui.DragFloat2('##pivot', pivot, 0.01, 0, 1, '%.2f')) {
      for (const each of regions) {
        if (pivot[0] === 0.5 && pivot[1] === 0.5) {
          delete each.pivot;
        } else {
          each.pivot = [Math.round(pivot[0] * 1000) / 1000, Math.round(pivot[1] * 1000) / 1000];
        }
      }
      this.changed('Change Pivot');
    }
    if (!locked) {
      if (ImGui.Button('Shrink to content')) {
        this.shrinkSelected();
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip('Makes the rectangle as small as what is not transparent in it');
      }
      ImGui.SameLine();
      if (ImGui.Button('Delete')) {
        this.deleteSelected();
      }
    }
    if (regions.length === 1) {
      this.renderPreview(region);
    }
  }
  private renderName(region: ImageAtlasRegionData, locked: boolean) {
    const { data } = this._session;
    this.label('Name', 'Interfaces name the region by this. They have to be changed when it is renamed.');
    if (locked) {
      ImGui.Text(region.name);
      return;
    }
    if (this._name.of !== region.name) {
      this._name = { of: region.name, text: [region.name] };
    }
    const { text } = this._name;
    if (customTextInput('##RegionName', text, 'Name', 0, ImGui.GetContentRegionAvail().x)) {
      const name = text[0].trim();
      if (name && !findRegion(data, name)) {
        this._session.rename(region.name, name);
        this._name.of = name;
        this.changed('Rename Region', true);
      }
    }
    const name = text[0].trim();
    if (name !== region.name) {
      ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.5, 0.4, 1));
      ImGui.TextWrapped(name ? 'There is another region of this name' : 'A region needs a name');
      ImGui.PopStyleColor();
    }
  }
  private renderPreview(region: ImageAtlasRegionData) {
    const { texture } = this._view;
    if (!texture) {
      return;
    }
    ImGui.Dummy(new ImGui.ImVec2(1, 4));
    ImGui.TextDisabled(region.border ? 'Stretched' : 'Preview');
    const width = Math.max(16, ImGui.GetContentRegionAvail().x);
    const at = ImGui.GetCursorScreenPos();
    ImGui.Dummy(new ImGui.ImVec2(width, PREVIEW_HEIGHT));
    const drawList = ImGui.GetWindowDrawList();
    const box = { x: at.x, y: at.y, width, height: PREVIEW_HEIGHT };
    const inner = { x: at.x + 8, y: at.y + 8, width: width - 16, height: PREVIEW_HEIGHT - 16 };
    drawCheckerboard(drawList, box);
    if (region.border) {
      drawNineSlice(drawList, texture, this.toRegion(region), inner);
    } else {
      drawRegion(drawList, texture, this.toRegion(region), inner, 4);
    }
  }

  private renderImage() {
    const { data, path } = this._session;
    ImGui.Text(PathUtils.basename(path));
    this.label('Image');
    ImGui.TextDisabled(data.image || 'None');
    if (data.image && ImGui.IsItemHovered()) {
      ImGui.SetTooltip(data.image);
    }
    if (data.pack) {
      return;
    }
    if (ImGui.Button('Choose...')) {
      this.run(this.chooseImage());
    }
    ImGui.SameLine();
    if (ImGui.Button('Import regions...')) {
      this.run(this.chooseList());
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Takes over the image and the regions of a JSON file made with TexturePacker');
    }
    if (data.image) {
      ImGui.TextWrapped('Drag over the image to add a region. Hold Shift to begin inside of another one.');
    }
  }
  private renderSlicing() {
    if (!ImGui.CollapsingHeader('Slice', ImGui.TreeNodeFlags.DefaultOpen)) {
      return;
    }
    const mode: [number] = [this._sliceMode];
    this.label('Method');
    if (ImGui.Combo('##SliceMode', mode, [...SLICE_MODES])) {
      this._sliceMode = mode[0];
    }
    const isAutomatic = this._sliceMode === 2;
    if (isAutomatic) {
      this.label('Alpha', 'Pixels count as transparent up to this alpha, 0 to 255');
      ImGui.SliderInt('##alpha', this._alpha, 0, 254);
      this.label('Min. size', 'Smaller pictures are left out, in pixels');
      ImGui.DragInt('##minSize', this._minSize, 0.1, 1, 256);
    } else {
      if (this._sliceMode === 0) {
        this.label('Cell', 'Width and height of a cell in pixels');
        ImGui.DragInt2('##cell', this._cell, 0.2, 1, 4096);
      } else {
        this.label('Cells', 'Columns and rows');
        ImGui.DragInt2('##count', this._count, 0.1, 1, 512);
      }
      this.label('Margin', 'From the left and the top of the image to the first cell');
      ImGui.DragInt2('##margin', this._margin, 0.1, 0, 4096);
      this.label('Spacing', 'Between two cells');
      ImGui.DragInt2('##spacing', this._spacing, 0.1, 0, 4096);
      ImGui.Checkbox('Skip empty cells', this._skipEmpty);
    }
    ImGui.Checkbox('Replace the regions there are', this._replace);
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Those that stay about where they are keep their names and borders');
    }
    this.label('Names', 'What the names begin with, a number follows');
    customTextInput('##prefix', this._prefix, 'Prefix', 0, ImGui.GetContentRegionAvail().x);
    const { rects, error } = this.getSlices();
    if (error) {
      ImGui.TextWrapped(error);
      return;
    }
    this._view.preview = rects;
    if (ImGui.Button(`Slice into ${rects.length}`) && rects.length > 0) {
      const prefix = this._prefix[0].trim() || 'region_';
      this.edit('Slice', (data) => addSlices(data, rects, prefix, this._replace[0]));
    }
  }
  /** What slicing would make of the image, kept while nothing changes */
  private getSlices() {
    const { pixels } = this._view;
    if (!pixels) {
      return { rects: [], error: '' };
    }
    const settings = [this._sliceMode, this._cell, this._count, this._margin, this._spacing];
    const key = JSON.stringify([
      this._session.imageKey,
      pixels.width,
      settings,
      this._alpha,
      this._minSize,
      this._skipEmpty
    ]);
    if (this._slices.key !== key) {
      let rects: AtlasRect[] = [];
      let error = '';
      try {
        rects = this.slice();
      } catch (err) {
        error = err instanceof Error ? err.message : `${err}`;
      }
      this._slices = { key, rects, error };
    }
    return this._slices;
  }
  private slice(): AtlasRect[] {
    const pixels = this._view.pixels!;
    const { width, height } = pixels;
    if (this._sliceMode === 2) {
      return sliceIslands(pixels, this._alpha[0], this._minSize[0]);
    }
    const byCount = this._sliceMode === 1;
    const rects = sliceGrid(width, height, {
      cell: byCount ? undefined : this._cell,
      margin: this._margin,
      spacing: this._spacing,
      count: byCount ? this._count : undefined
    });
    return this._skipEmpty[0] ? rects.filter((rect) => !!shrinkRect(pixels, rect)) : rects;
  }

  private renderPacking() {
    const { data } = this._session;
    if (!ImGui.CollapsingHeader('Pack', data.pack ? ImGui.TreeNodeFlags.DefaultOpen : 0)) {
      return;
    }
    const pack = data.pack ?? { ...DEFAULT_PACK_OPTIONS, sources: [] };
    ImGui.TextWrapped(
      data.pack
        ? 'The image is made of these files. The regions are named by them.'
        : 'Puts single images together into a new image, with a region for each.'
    );
    for (const source of pack.sources) {
      ImGui.PushID(source);
      if (this.iconButton('cancel', 'Take it out of the atlas', !this._busy)) {
        const sources = pack.sources.filter((other) => other !== source);
        if (sources.length > 0) {
          this.run(this.pack({ ...pack, sources }));
        }
      }
      ImGui.AlignTextToFramePadding();
      ImGui.Text(source.replace(/^\/assets\//, ''));
      ImGui.PopID();
    }
    if (ImGui.Button('Add directories...') && !this._busy) {
      this.run(this.chooseDirectories());
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Images and directories can also be dropped on the view');
    }
    if (!data.pack) {
      return;
    }
    const settings = { ...DEFAULT_PACK_OPTIONS, ...data.pack };
    const padding: [number] = [settings.padding];
    this.label('Padding', 'Pixels between the pictures, which keep them from showing in one another');
    if (ImGui.SliderInt('##padding', padding, 0, 16)) {
      data.pack.padding = padding[0];
      this.changed('Change Padding');
    }
    const maxSize: [number] = [Math.max(0, MAX_SIZES.indexOf(settings.maxSize))];
    this.label('Max. size', 'Largest width and height of the image');
    if (
      ImGui.Combo(
        '##maxSize',
        maxSize,
        MAX_SIZES.map((size) => `${size}`)
      )
    ) {
      data.pack.maxSize = MAX_SIZES[maxSize[0]];
      this.changed('Change Size');
    }
    const trim: [boolean] = [settings.trim];
    if (ImGui.Checkbox('Cut off transparent edges', trim)) {
      data.pack.trim = trim[0];
      this.changed('Change Trimming');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Saves space. The pictures are shown as large as before.');
    }
    if (ImGui.Button('Pack again') && !this._busy) {
      this.run(this.pack({ ...data.pack }));
    }
    ImGui.SameLine();
    if (ImGui.Button('Unlink') && !this._busy) {
      this.edit('Unlink Images', (data) => void delete data.pack);
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Forgets the files, so that the regions can be moved and renamed freely');
    }
  }
}
