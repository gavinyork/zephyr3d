import { ImGui } from '@zephyr3d/imgui';
import type { EditorPlugin, EditorPluginContext, EditorPluginWindowContext } from '../core/pluginapi';
import type { Editor } from '../core/editor';
import type { ProjectBuildOptions } from '../core/services/project';
import type {
  DesktopR2UploadOptions,
  DesktopR2UploadProgress,
  DesktopR2UploadResponse,
  DesktopR2UploadResult
} from '../core/services/desktop';
import { getDesktopAPI, isDesktopApp } from '../core/services/desktop';
import { customTextInput } from '../components/textinput';
import { fileListFileName } from '../core/build/templates';

/**
 * Built-in plugin: uploads to a Cloudflare R2 bucket, in one of three ways:
 * - build: builds the current project and uploads the build;
 * - project: uploads the current project's files as Export Project takes them, with the file list
 *   Open Remote Project opens a project by, so the project can be opened from the bucket;
 * - folder: uploads any folder.
 * Each can instead pack the files into one zip archive, made by the main process, and upload that.
 *
 * The upload itself runs in the desktop app's main process (see electron/r2upload.cjs): R2's S3
 * API sends no CORS headers to the page, and telling the files the bucket already holds takes MD5,
 * which the page does not have. So the command is desktop only.
 *
 * The secret access key is a secret setting, kept encrypted by the main process the way the LLM
 * API keys are. This plugin never reads it: the upload names the setting, and the main process
 * decrypts it there.
 */

export const R2_PUBLISH_PLUGIN_ID = 'zephyr3d.publish-r2';

/** The plain settings; the secret access key is not among what the page reads */
type R2Settings = {
  accountId: string;
  accessKeyId: string;
};

/** The secret setting holding the secret access key */
const SECRET_ACCESS_KEY = 'secretAccessKey';

type UploadMode = 'build' | 'project' | 'folder';

type R2State = {
  /** What was uploaded last */
  mode?: UploadMode;
  /** Last destination of a build, per project directory */
  destinations?: Record<string, string>;
  /** Last destination of the project folder, per project directory */
  projectDestinations?: Record<string, string>;
  /** Last destination per folder uploaded */
  folderDestinations?: Record<string, string>;
  /** Folder uploaded last */
  folder?: string;
  deleteStale?: boolean;
  /** Whether each way of uploading packs the files into a zip archive */
  compress?: Partial<Record<UploadMode, boolean>>;
  /** Archive names entered, by "<mode>:<project directory or folder>"; a default name otherwise */
  archiveNames?: Record<string, string>;
};

const MODES: { mode: UploadMode; label: string }[] = [
  { mode: 'build', label: 'Build the project and upload the build' },
  { mode: 'project', label: 'Upload the project folder' },
  { mode: 'folder', label: 'Upload a folder' }
];

/** What is uploaded, as the texts name it */
const NOUNS: Record<UploadMode, string> = {
  build: 'build',
  project: 'project',
  folder: 'local folder'
};

const PLACEHOLDERS: Record<UploadMode, string> = {
  build: 'my-bucket/demos/my-project',
  project: 'my-bucket/projects/my-project',
  folder: 'my-bucket/files'
};

const TITLE = 'Upload to R2';
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const ABSOLUTE_PATH = /^([a-zA-Z]:[\\/]|\\\\|\/)/;
const ERROR_COLOR = new ImGui.ImVec4(1, 0.45, 0.4, 1);
const OK_COLOR = new ImGui.ImVec4(0.5, 0.9, 0.5, 1);

function formatBytes(bytes: number) {
  return bytes >= 1 << 20
    ? `${(bytes / (1 << 20)).toFixed(1)} MB`
    : bytes >= 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`;
}

/** The project's directory on disk, or null for a project kept in the editor's own storage */
function getProjectDirectory(editor: Editor) {
  const project = editor.currentProject;
  const dir = project?.path || project?.uuid || '';
  return ABSOLUTE_PATH.test(dir) ? dir.replace(/[\\/]+$/, '') : null;
}

/** "bucket" or "bucket/folder", or why it is not one */
function checkDestination(destination: string) {
  const target = destination.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const bucket = target.split('/')[0];
  if (!bucket) {
    return 'Enter the bucket, optionally followed by a folder: my-bucket/demos/riad';
  }
  if (!BUCKET_NAME.test(bucket)) {
    return `"${bucket}" is not a bucket name: 3 to 63 lowercase letters, digits and hyphens`;
  }
  return null;
}

/** Whether one destination is the other or holds it, so deleting stale files in one removes the other */
function destinationsOverlap(a: string, b: string) {
  const key = (destination: string) =>
    `${destination.trim().replace(/\\/g, '/').split('/').filter(Boolean).join('/')}/`;
  const ka = key(a);
  const kb = key(b);
  return ka !== '/' && kb !== '/' && (ka.startsWith(kb) || kb.startsWith(ka));
}

/** One run of the command: the form, then the build or listing, the upload and what came of it */
class UploadSession {
  private stage: 'form' | 'preparing' | 'uploading' | 'done' | 'failed' = 'form';
  private mode: UploadMode;
  private readonly destinations: Record<UploadMode, [string]>;
  private readonly folder: [string];
  private readonly deleteStale: [boolean];
  private readonly compress: Record<UploadMode, [boolean]>;
  private readonly archiveNames: Record<UploadMode, [string]>;
  /** Name of the archive being uploaded, or empty when the files go up one by one */
  private packing = '';
  private editingBuildOptions = false;
  private pickingFolder = false;
  private formError = '';
  private prepareMessage = '';
  private prepareFraction = 0;
  private progress: DesktopR2UploadProgress | null = null;
  private jobId = '';
  private cancelling = false;
  private result: DesktopR2UploadResult | null = null;
  private error = '';
  private readonly barSize = new ImGui.ImVec2(0, 6);

  /**
   * @param projectDir - Directory of the open project, or null when no project on disk is open,
   *   which leaves only uploading a folder
   */
  constructor(
    private readonly editor: Editor,
    private readonly ctx: EditorPluginContext,
    private readonly projectDir: string | null,
    private readonly settings: R2Settings,
    private readonly state: R2State,
    private buildOptions: ProjectBuildOptions
  ) {
    this.mode = projectDir ? (state.mode ?? 'build') : 'folder';
    this.folder = [state.folder ?? ''];
    this.destinations = {
      build: [(projectDir && state.destinations?.[projectDir]) || ''],
      project: [(projectDir && state.projectDestinations?.[projectDir]) || ''],
      folder: [state.folderDestinations?.[this.folder[0]] ?? '']
    };
    this.deleteStale = [!!state.deleteStale];
    this.compress = {
      build: [!!state.compress?.build],
      project: [!!state.compress?.project],
      folder: [!!state.compress?.folder]
    };
    this.archiveNames = {
      build: [state.archiveNames?.[this.archiveKey('build')] ?? ''],
      project: [state.archiveNames?.[this.archiveKey('project')] ?? ''],
      folder: [state.archiveNames?.[this.archiveKey('folder')] ?? '']
    };
  }

  /** What the archive name entered for a way of uploading is kept by */
  private archiveKey(mode: UploadMode) {
    return mode === 'folder' ? `folder:${this.folder[0].trim()}` : `${mode}:${this.projectDir}`;
  }

  /** The archive name used when none is entered: as Export Project and Build Project name theirs */
  private defaultArchiveName() {
    const base =
      this.mode === 'folder'
        ? (this.folder[0]
            .trim()
            .replace(/[\\/]+$/, '')
            .split(/[\\/]/)
            .pop() ?? '')
        : (this.editor.currentProject?.name ?? '');
    const name = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
    return `${name || 'archive'}${this.mode === 'build' ? '_dist' : ''}.zip`;
  }

  /** The archive name to upload under, ending in .zip */
  private archiveName() {
    const name = this.archiveNames[this.mode][0].trim() || this.defaultArchiveName();
    return /\.zip$/i.test(name) ? name : `${name}.zip`;
  }

  get running() {
    return this.stage === 'preparing' || this.stage === 'uploading';
  }

  cancel() {
    if (this.stage === 'uploading' && this.jobId && !this.cancelling) {
      this.cancelling = true;
      void getDesktopAPI()?.publish?.cancel(this.jobId);
    }
  }

  render(win: EditorPluginWindowContext<null>) {
    this.barSize.x = ImGui.GetContentRegionAvail().x;
    switch (this.stage) {
      case 'form':
        this.renderForm(win);
        break;
      case 'preparing':
        ImGui.TextWrapped(this.prepareMessage);
        ImGui.ProgressBar(this.prepareFraction, this.barSize, '');
        if (this.mode === 'build') {
          ImGui.TextDisabled('Building into the project folder; the upload starts when it is done.');
        }
        break;
      case 'uploading':
        this.renderUpload();
        break;
      case 'done':
        this.renderDone(win);
        break;
      case 'failed':
        ImGui.TextColored(ERROR_COLOR, this.error);
        ImGui.Separator();
        if (ImGui.Button('Back')) {
          this.stage = 'form';
        }
        ImGui.SameLine();
        if (ImGui.Button('Close')) {
          win.close(null);
        }
        break;
    }
  }

  private renderForm(win: EditorPluginWindowContext<null>) {
    const noun = NOUNS[this.mode];
    for (const { mode, label } of MODES) {
      if ((mode === 'folder' || this.projectDir) && ImGui.RadioButton(label, this.mode === mode)) {
        this.mode = mode;
        this.formError = '';
      }
    }
    if (!this.projectDir) {
      ImGui.TextDisabled(
        this.editor.currentProject
          ? 'The project is kept in the editor storage, not in a folder on disk; export it and open the folder to build or upload it.'
          : 'Open a project to build it or upload its folder.'
      );
    }
    ImGui.Separator();
    const packing = this.compress[this.mode][0];
    switch (this.mode) {
      case 'build':
        ImGui.TextWrapped(
          packing
            ? 'Builds the project into its dist folder and uploads the build packed into one zip archive.'
            : 'Builds the project into its dist folder and uploads the build.'
        );
        break;
      case 'project':
        ImGui.TextWrapped(
          packing
            ? `Packs the project into one zip archive as Export Project does, without the dist, .cache and libs folders and with ${fileListFileName}, and uploads it.`
            : `Uploads the project as Export Project takes it, without the dist, .cache and libs folders, and adds ${fileListFileName}, so Open Remote Project opens the project from the folder's URL.`
        );
        break;
      case 'folder':
        ImGui.TextWrapped(
          packing
            ? 'Packs every file in a folder into one zip archive, keeping their paths in the folder, and uploads it.'
            : 'Uploads every file in a folder, keeping the paths of the files in it.'
        );
        ImGui.Spacing();
        ImGui.Text('Folder to upload:');
        ImGui.SetNextItemWidth(-90);
        customTextInput('##r2-folder', this.folder, 'C:\\path\\to\\folder');
        ImGui.SameLine();
        if (ImGui.Button('Browse...##r2-folder') && !this.pickingFolder) {
          void this.pickFolder();
        }
        break;
    }
    ImGui.Checkbox('Pack into a zip archive##r2-compress', this.compress[this.mode]);
    if (packing) {
      ImGui.Text('Archive name:');
      ImGui.SameLine();
      ImGui.SetNextItemWidth(-1);
      customTextInput(`##r2-archive-${this.mode}`, this.archiveNames[this.mode], this.defaultArchiveName());
    }
    ImGui.Spacing();
    ImGui.Text('Upload to (bucket/folder):');
    ImGui.SetNextItemWidth(-1);
    customTextInput(`##r2-destination-${this.mode}`, this.destinations[this.mode], PLACEHOLDERS[this.mode]);
    ImGui.TextDisabled(
      packing
        ? 'The archive lands in this folder, replacing one of the same name; nothing else there is touched.'
        : this.mode === 'build'
          ? 'The build lands under this folder; its page is <folder>/index.html.'
          : this.mode === 'project'
            ? 'The project lands under this folder.'
            : 'The files land under this folder.'
    );
    if (!packing) {
      ImGui.Checkbox(
        `Delete files in the folder that are no longer in the ${noun}##r2-delete-stale`,
        this.deleteStale
      );
    }
    if (!packing && this.deleteStale[0] && this.mode !== 'folder') {
      // The build and the project folder of a project are uploaded apart; one inside the other
      // would lose the other's files to the deletion
      const other: UploadMode = this.mode === 'build' ? 'project' : 'build';
      const otherDestination = this.destinations[other][0];
      if (otherDestination && destinationsOverlap(this.destinations[this.mode][0], otherDestination)) {
        ImGui.TextColored(
          ERROR_COLOR,
          `The ${other === 'build' ? 'build' : 'project folder'} goes to ${otherDestination.trim()}, which overlaps this folder: the deletion would remove its files.`
        );
      }
    }
    if (this.mode === 'build') {
      ImGui.TextDisabled(
        `Build: ${this.buildOptions.minify ? 'JavaScript minified' : 'JavaScript not minified'}${
          this.buildOptions.debugOverlayHotkey
            ? `, debug overlay on ${this.buildOptions.debugOverlayHotkey}`
            : ''
        }`
      );
      ImGui.SameLine();
      if (ImGui.Button('Build Options...') && !this.editingBuildOptions) {
        void this.editBuildOptions();
      }
    }
    if (this.mode !== 'folder' && this.editor.sceneChanged) {
      ImGui.TextColored(ERROR_COLOR, `The scene has unsaved changes; the ${noun} uses the saved files.`);
    }
    if (this.formError) {
      ImGui.TextColored(ERROR_COLOR, this.formError);
    }
    ImGui.Separator();
    if (ImGui.Button(this.mode === 'build' ? 'Build and Upload' : 'Upload')) {
      this.formError = this.checkForm() ?? '';
      if (!this.formError) {
        void this.run();
      }
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      win.close(null);
    }
  }

  private checkForm() {
    if (this.mode === 'folder') {
      const folder = this.folder[0].trim();
      if (!folder) {
        return 'Choose the folder to upload.';
      }
      if (!ABSOLUTE_PATH.test(folder)) {
        return `"${folder}" is not a full path; choose the folder with Browse...`;
      }
    }
    if (this.compress[this.mode][0]) {
      const name = this.archiveNames[this.mode][0].trim();
      if (/[\\/]/.test(name)) {
        return 'The archive name is a file name; put folders in Upload to.';
      }
      if (/[\u0000-\u001f]/.test(name) || /^\.+$/.test(name)) {
        return `"${name}" is not a file name.`;
      }
    }
    return checkDestination(this.destinations[this.mode][0]);
  }

  private renderUpload() {
    const noun = NOUNS[this.mode];
    const p = this.progress;
    if (this.packing) {
      this.renderArchiveProgress(p);
    } else if (!p || p.phase === 'scan' || p.phase === 'list') {
      ImGui.Text('Reading what the bucket holds...');
      ImGui.ProgressBar(0, this.barSize, '');
    } else if (p.phase === 'compare') {
      ImGui.Text(`Comparing the ${noun} with the bucket: ${p.done} of ${p.total} files`);
      ImGui.ProgressBar(p.total > 0 ? p.done / p.total : 0, this.barSize, '');
    } else if (p.phase === 'upload') {
      const bytesTotal = p.bytesTotal ?? 0;
      ImGui.Text(
        `Uploading ${p.done} of ${p.total} files, ${formatBytes(p.bytesDone ?? 0)} of ${formatBytes(bytesTotal)}`
      );
      ImGui.ProgressBar(bytesTotal > 0 ? (p.bytesDone ?? 0) / bytesTotal : 1, this.barSize, '');
      ImGui.TextDisabled(`${p.unchanged ?? 0} files unchanged and skipped`);
    } else {
      ImGui.Text(`Deleting files no longer in the ${noun}: ${p.done} of ${p.total}`);
      ImGui.ProgressBar(p.total > 0 ? p.done / p.total : 1, this.barSize, '');
    }
    if (p?.file) {
      ImGui.TextDisabled(p.file);
    }
    ImGui.Separator();
    if (this.cancelling) {
      ImGui.TextDisabled('Cancelling...');
    } else if (ImGui.Button('Cancel')) {
      this.cancel();
    }
  }

  private renderArchiveProgress(p: DesktopR2UploadProgress | null) {
    if (!p || p.phase === 'scan') {
      ImGui.Text('Listing the files to pack...');
      ImGui.ProgressBar(0, this.barSize, '');
    } else if (p.phase === 'compress') {
      const bytesTotal = p.bytesTotal ?? 0;
      ImGui.Text(
        `Packing ${p.done} of ${p.total} files, ${formatBytes(p.bytesDone ?? 0)} of ${formatBytes(bytesTotal)}`
      );
      ImGui.ProgressBar(bytesTotal > 0 ? (p.bytesDone ?? 0) / bytesTotal : 0, this.barSize, '');
    } else if (p.phase === 'list') {
      ImGui.Text('Reading what the bucket holds...');
      ImGui.ProgressBar(0, this.barSize, '');
    } else if (p.phase === 'compare') {
      ImGui.Text(`Comparing ${this.packing} with the bucket`);
      ImGui.ProgressBar(p.total > 0 ? p.done / p.total : 0, this.barSize, '');
    } else {
      const bytesTotal = p.bytesTotal ?? 0;
      ImGui.Text(`Uploading ${this.packing}, ${formatBytes(p.bytesDone ?? 0)} of ${formatBytes(bytesTotal)}`);
      ImGui.ProgressBar(bytesTotal > 0 ? (p.bytesDone ?? 0) / bytesTotal : 1, this.barSize, '');
    }
  }

  private renderDone(win: EditorPluginWindowContext<null>) {
    const noun = NOUNS[this.mode];
    const r = this.result!;
    const location = `${r.bucket}/${r.prefix}`;
    let copyPath: string;
    if (r.archive) {
      copyPath = `${location}${r.archive.name}`;
      ImGui.TextColored(OK_COLOR, 'Uploaded');
      ImGui.Text(
        r.unchanged > 0
          ? 'The bucket holds this archive already; nothing was sent.'
          : `Uploaded ${r.archive.name}, ${formatBytes(r.archive.size)}`
      );
      ImGui.TextDisabled(
        `${r.files} files, ${formatBytes(r.archive.sourceBytes)} packed into ${formatBytes(r.archive.size)}, ${r.seconds.toFixed(1)} s`
      );
      ImGui.Text(`Archive: ${copyPath}`);
      if (r.archive.dropped > 0) {
        ImGui.TextDisabled(
          `Dropped ${r.archive.dropped} unfinished upload${r.archive.dropped > 1 ? 's' : ''} of it an earlier attempt left in the bucket`
        );
      }
    } else {
      copyPath = this.mode === 'build' ? `${location}index.html` : location;
      ImGui.TextColored(
        r.failures.length > 0 ? ERROR_COLOR : OK_COLOR,
        r.failures.length > 0 ? 'Uploaded with errors' : 'Uploaded'
      );
      ImGui.Text(`Uploaded ${r.uploaded} files (${formatBytes(r.bytes)}), ${r.unchanged} unchanged`);
      if (r.deleted > 0) {
        ImGui.Text(`Deleted ${r.deleted} files no longer in the ${noun}`);
      }
      ImGui.TextDisabled(`${r.files} files in the ${noun}, ${r.seconds.toFixed(1)} s`);
      if (this.mode === 'build') {
        ImGui.Text(`Page: ${copyPath}`);
      } else {
        ImGui.Text(`Folder: ${copyPath}`);
      }
      if (this.mode === 'project') {
        ImGui.TextWrapped(
          "To open it, give Open Remote Project the folder's public URL; the bucket needs a CORS rule letting the editor's site read it."
        );
      }
    }
    for (const failure of r.failures.slice(0, 5)) {
      ImGui.TextColored(ERROR_COLOR, failure);
    }
    if (r.failures.length > 5) {
      ImGui.TextColored(ERROR_COLOR, `and ${r.failures.length - 5} more`);
    }
    if (r.failures.length > 0 && !r.archive) {
      ImGui.TextDisabled('Upload again to retry them; the files that made it are skipped.');
    }
    ImGui.Separator();
    if (
      ImGui.Button(
        r.archive ? 'Copy Archive Path' : this.mode === 'build' ? 'Copy Page Path' : 'Copy Folder Path'
      )
    ) {
      ImGui.SetClipboardText(copyPath);
    }
    ImGui.SameLine();
    if (ImGui.Button('Close')) {
      win.close(null);
    }
  }

  /** The same options Build Project asks for, kept with the project */
  private async editBuildOptions() {
    this.editingBuildOptions = true;
    try {
      this.buildOptions = (await this.editor.editBuildOptions('OK')) ?? this.buildOptions;
    } finally {
      this.editingBuildOptions = false;
    }
  }

  private async pickFolder() {
    const fs = getDesktopAPI()?.fs;
    if (!fs?.pickDirectory) {
      return;
    }
    this.pickingFolder = true;
    try {
      const folder = await fs.pickDirectory({
        title: 'Select the Folder to Upload',
        defaultPath: this.folder[0].trim() || undefined,
        buttonLabel: 'Select Folder'
      });
      if (folder) {
        this.folder[0] = folder;
        // Where this folder went last time, if it went anywhere
        const destination = this.state.folderDestinations?.[folder];
        if (destination) {
          this.destinations.folder[0] = destination;
        }
        // The archive name entered for this folder, or the default one from its name
        this.archiveNames.folder[0] = this.state.archiveNames?.[this.archiveKey('folder')] ?? '';
        this.formError = '';
      }
    } finally {
      this.pickingFolder = false;
    }
  }

  private async rememberChoices(destination: string) {
    const state = this.state;
    if (this.mode === 'build') {
      state.destinations = { ...state.destinations, [this.projectDir!]: destination };
    } else if (this.mode === 'project') {
      state.projectDestinations = { ...state.projectDestinations, [this.projectDir!]: destination };
    } else {
      state.folder = this.folder[0].trim();
      state.folderDestinations = { ...state.folderDestinations, [state.folder]: destination };
    }
    state.mode = this.mode;
    state.deleteStale = this.deleteStale[0];
    state.compress = { ...state.compress, [this.mode]: this.compress[this.mode][0] };
    // Only a name entered is kept; without one the default follows the project or folder name
    const archiveNames = { ...state.archiveNames };
    const archiveName = this.archiveNames[this.mode][0].trim();
    if (archiveName) {
      archiveNames[this.archiveKey(this.mode)] = archiveName;
    } else {
      delete archiveNames[this.archiveKey(this.mode)];
    }
    state.archiveNames = archiveNames;
    await this.ctx.system.saveState(state);
  }

  /** Builds the project; the folder to upload and what to call once done with it, or null when it failed */
  private async build(): Promise<{ root: string; release: () => void } | null> {
    this.prepareMessage = 'Building...';
    let build: Awaited<ReturnType<Editor['buildProjectToDist']>>;
    try {
      build = await this.editor.buildProjectToDist((message, current, total) => {
        this.prepareMessage = message;
        this.prepareFraction = total > 0 ? current / total : 0;
      }, this.buildOptions);
    } catch (err) {
      this.fail(`The build failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (!build) {
      this.fail('Set a startup scene or startup script in Project Settings first.');
      return null;
    }
    return { root: `${this.projectDir}/dist`, release: build.release };
  }

  /** The project's files and its file list, or null when they could not be listed */
  private async listProject(): Promise<Pick<DesktopR2UploadOptions, 'root' | 'files' | 'extraFiles'> | null> {
    this.prepareMessage = 'Listing the project files...';
    try {
      const { files, fileList } = await this.editor.listProjectContent();
      return {
        root: this.projectDir!,
        files: files.map((file) => file.path.replace(/^\/+/, '')),
        extraFiles: [{ path: fileListFileName, content: JSON.stringify(fileList, null, 2) }]
      };
    } catch (err) {
      this.fail(`Listing the project files failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async run() {
    // Off the form first, so a second click does not start another upload
    this.stage = 'preparing';
    this.prepareMessage = 'Preparing...';
    this.prepareFraction = 0;
    const destination = this.destinations[this.mode][0].trim();
    this.packing = this.compress[this.mode][0] ? this.archiveName() : '';
    await this.rememberChoices(destination).catch((err) => {
      console.warn(`Remembering the R2 upload choices failed: ${err}`);
    });

    let source: Pick<DesktopR2UploadOptions, 'root' | 'files' | 'extraFiles'> | null;
    let release: (() => void) | null = null;
    if (this.mode === 'build') {
      const build = await this.build();
      source = build ? { root: build.root } : null;
      release = build?.release ?? null;
    } else if (this.mode === 'project') {
      source = await this.listProject();
    } else {
      source = { root: this.folder[0].trim() };
    }
    if (!source) {
      return;
    }

    try {
      const api = getDesktopAPI()?.publish;
      if (!api) {
        this.fail('This version of the desktop app cannot upload; restart the editor.');
        return;
      }
      this.stage = 'uploading';
      this.progress = null;
      this.cancelling = false;
      this.jobId = `r2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const response = await api.uploadToR2(
        this.jobId,
        {
          ...source,
          destination,
          accountId: this.settings.accountId,
          accessKeyId: this.settings.accessKeyId,
          secretAccessKeyRef: { pluginId: R2_PUBLISH_PLUGIN_ID, key: SECRET_ACCESS_KEY },
          ...(this.packing ? { archive: this.packing } : { deleteStale: this.deleteStale[0] })
        },
        (progress) => {
          this.progress = progress;
        }
      );
      if (response.ok) {
        this.result = (response as Extract<DesktopR2UploadResponse, { ok: true }>).result;
        this.stage = 'done';
      } else {
        const failure = response as Extract<DesktopR2UploadResponse, { ok: false }>;
        // Files sent one by one are skipped next time; an archive in parts is dropped and sent anew
        this.fail(
          failure.cancelled
            ? this.packing
              ? 'Cancelled.'
              : 'Cancelled. Upload again to send the rest.'
            : failure.error
        );
      }
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    } finally {
      this.jobId = '';
      release?.();
    }
  }

  private fail(message: string) {
    this.error = message;
    this.stage = 'failed';
  }
}

/**
 * Creates the built-in plugin that uploads a build of the current project, the project folder or
 * any folder to Cloudflare R2
 * @param editor - The editor, whose build and project it uploads
 */
export function createR2PublishPlugin(editor: Editor): EditorPlugin {
  let session: UploadSession | null = null;
  const upload = async (ctx: EditorPluginContext) => {
    if (session) {
      return;
    }
    if (!isDesktopApp() || !getDesktopAPI()?.publish) {
      await ctx.ui.message(TITLE, 'Uploading to R2 needs the desktop app.');
      return;
    }
    // Read past ctx.system.getSettings(), which would decrypt the secret into the page
    const settings = await editor.getPluginSettings<R2Settings>(R2_PUBLISH_PLUGIN_ID);
    const secrets = await editor.getPluginSecretStatus(R2_PUBLISH_PLUGIN_ID);
    if (
      !settings?.accountId?.trim() ||
      !settings.accessKeyId?.trim() ||
      !secrets?.configured.includes(SECRET_ACCESS_KEY)
    ) {
      await ctx.ui.message(
        TITLE,
        'Enter the account id and the keys of an R2 API token first: Project > Plugin Manager..., then Settings... of "Publish to Cloudflare R2".',
        460
      );
      return;
    }
    const projectDir = editor.currentProject ? getProjectDirectory(editor) : null;
    const state = (await ctx.system.getState<R2State>()) ?? {};
    const buildOptions = projectDir ? await editor.getBuildOptions() : {};
    session = new UploadSession(editor, ctx, projectDir, settings, state, buildOptions);
    try {
      await ctx.ui.openDialog<null>({
        id: 'publish-r2',
        title: TITLE,
        width: 540,
        noResize: true,
        render: (win) => session!.render(win)
      });
    } finally {
      // Closed another way while uploading: stop the upload with it
      session.cancel();
      session = null;
    }
  };
  return {
    id: R2_PUBLISH_PLUGIN_ID,
    name: 'Publish to Cloudflare R2',
    version: '1.2.0',
    description:
      'Adds Project > Upload to R2..., which uploads a build of the current project, the project folder or any folder to a Cloudflare R2 bucket, sending only the files that changed or packing them into one zip archive (desktop app).',
    settings: {
      accountId: {
        type: 'string',
        label: 'Account ID',
        description: 'Cloudflare account id, shown on the R2 overview page'
      },
      accessKeyId: {
        type: 'string',
        label: 'Access Key ID',
        description: 'Of an R2 API token with Object Read & Write on the bucket (R2 > Manage API tokens)'
      },
      [SECRET_ACCESS_KEY]: {
        type: 'string',
        label: 'Secret Access Key',
        secret: true,
        description:
          'Shown once when the token is created. Kept encrypted by the system, like the LLM API keys.'
      }
    },
    activate(ctx) {
      ctx.registerMenuItems({
        location: 'main',
        parentId: 'project',
        items: [
          {
            id: `${R2_PUBLISH_PLUGIN_ID}.upload`,
            label: `${TITLE}...`,
            visible: () => isDesktopApp(),
            enabled: () => !session,
            action: () => void upload(ctx)
          }
        ]
      });
    }
  };
}
