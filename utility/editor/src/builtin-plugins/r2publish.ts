import { ImGui } from '@zephyr3d/imgui';
import type { EditorPlugin, EditorPluginContext, EditorPluginWindowContext } from '../core/pluginapi';
import type { Editor } from '../core/editor';
import type { ProjectBuildOptions } from '../core/services/project';
import type {
  DesktopR2UploadProgress,
  DesktopR2UploadResponse,
  DesktopR2UploadResult
} from '../core/services/desktop';
import { getDesktopAPI, isDesktopApp } from '../core/services/desktop';
import { customTextInput } from '../components/textinput';

/**
 * Built-in plugin: builds the current project and uploads the build to a Cloudflare R2 bucket.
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

type R2State = {
  /** Last destination per project directory */
  destinations?: Record<string, string>;
  deleteStale?: boolean;
};

const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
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
  return /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(dir) ? dir.replace(/[\\/]+$/, '') : null;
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

/** One run of the command: the form, then the build, the upload and what came of it */
class PublishSession {
  private stage: 'form' | 'building' | 'uploading' | 'done' | 'failed' = 'form';
  private readonly destination: [string];
  private readonly deleteStale: [boolean];
  private editingBuildOptions = false;
  private formError = '';
  private buildMessage = '';
  private buildFraction = 0;
  private progress: DesktopR2UploadProgress | null = null;
  private jobId = '';
  private cancelling = false;
  private result: DesktopR2UploadResult | null = null;
  private error = '';
  private readonly barSize = new ImGui.ImVec2(0, 6);

  constructor(
    private readonly editor: Editor,
    private readonly ctx: EditorPluginContext,
    private readonly projectDir: string,
    private readonly settings: R2Settings,
    private readonly state: R2State,
    private buildOptions: ProjectBuildOptions
  ) {
    this.destination = [state.destinations?.[projectDir] ?? ''];
    this.deleteStale = [!!state.deleteStale];
  }

  get running() {
    return this.stage === 'building' || this.stage === 'uploading';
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
      case 'building':
        ImGui.TextWrapped(this.buildMessage || 'Building...');
        ImGui.ProgressBar(this.buildFraction, this.barSize, '');
        ImGui.TextDisabled('Building into the project folder; the upload starts when it is done.');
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
    ImGui.TextWrapped('Builds the project into its dist folder and uploads the build to Cloudflare R2.');
    ImGui.Spacing();
    ImGui.Text('Upload to (bucket/folder):');
    ImGui.SetNextItemWidth(-1);
    customTextInput('##r2-destination', this.destination, 'my-bucket/demos/my-project');
    ImGui.TextDisabled('The build lands under this folder; its page is <folder>/index.html.');
    ImGui.Checkbox('Delete files in the folder that are no longer in the build', this.deleteStale);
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
    if (this.editor.sceneChanged) {
      ImGui.TextColored(ERROR_COLOR, 'The scene has unsaved changes; the build uses the saved files.');
    }
    if (this.formError) {
      ImGui.TextColored(ERROR_COLOR, this.formError);
    }
    ImGui.Separator();
    if (ImGui.Button('Build and Upload')) {
      this.formError = checkDestination(this.destination[0]) ?? '';
      if (!this.formError) {
        void this.run();
      }
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      win.close(null);
    }
  }

  private renderUpload() {
    const p = this.progress;
    if (!p || p.phase === 'scan' || p.phase === 'list') {
      ImGui.Text('Reading what the bucket holds...');
      ImGui.ProgressBar(0, this.barSize, '');
    } else if (p.phase === 'compare') {
      ImGui.Text(`Comparing the build with the bucket: ${p.done} of ${p.total} files`);
      ImGui.ProgressBar(p.total > 0 ? p.done / p.total : 0, this.barSize, '');
    } else if (p.phase === 'upload') {
      const bytesTotal = p.bytesTotal ?? 0;
      ImGui.Text(
        `Uploading ${p.done} of ${p.total} files, ${formatBytes(p.bytesDone ?? 0)} of ${formatBytes(bytesTotal)}`
      );
      ImGui.ProgressBar(bytesTotal > 0 ? (p.bytesDone ?? 0) / bytesTotal : 1, this.barSize, '');
      ImGui.TextDisabled(`${p.unchanged ?? 0} files unchanged and skipped`);
    } else {
      ImGui.Text(`Deleting files no longer in the build: ${p.done} of ${p.total}`);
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

  private renderDone(win: EditorPluginWindowContext<null>) {
    const r = this.result!;
    const location = `${r.bucket}/${r.prefix}`;
    ImGui.TextColored(
      r.failures.length > 0 ? ERROR_COLOR : OK_COLOR,
      r.failures.length > 0 ? 'Uploaded with errors' : 'Uploaded'
    );
    ImGui.Text(`Uploaded ${r.uploaded} files (${formatBytes(r.bytes)}), ${r.unchanged} unchanged`);
    if (r.deleted > 0) {
      ImGui.Text(`Deleted ${r.deleted} files no longer in the build`);
    }
    ImGui.TextDisabled(`${r.files} files in the build, ${r.seconds.toFixed(1)} s`);
    ImGui.Text(`Page: ${location}index.html`);
    for (const failure of r.failures.slice(0, 5)) {
      ImGui.TextColored(ERROR_COLOR, failure);
    }
    if (r.failures.length > 5) {
      ImGui.TextColored(ERROR_COLOR, `and ${r.failures.length - 5} more`);
    }
    if (r.failures.length > 0) {
      ImGui.TextDisabled('Upload again to retry them; the files that made it are skipped.');
    }
    ImGui.Separator();
    if (ImGui.Button('Copy Page Path')) {
      ImGui.SetClipboardText(`${location}index.html`);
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

  private async run() {
    const destination = this.destination[0].trim();
    this.state.destinations = { ...this.state.destinations, [this.projectDir]: destination };
    this.state.deleteStale = this.deleteStale[0];
    await this.ctx.system.saveState(this.state);

    this.stage = 'building';
    this.buildMessage = 'Building...';
    this.buildFraction = 0;
    let build: Awaited<ReturnType<Editor['buildProjectToDist']>>;
    try {
      build = await this.editor.buildProjectToDist((message, current, total) => {
        this.buildMessage = message;
        this.buildFraction = total > 0 ? current / total : 0;
      }, this.buildOptions);
    } catch (err) {
      this.fail(`The build failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (!build) {
      this.fail('Set a startup scene or startup script in Project Settings first.');
      return;
    }

    const api = getDesktopAPI()?.publish;
    if (!api) {
      build.release();
      this.fail('This version of the desktop app cannot upload; restart the editor.');
      return;
    }
    this.stage = 'uploading';
    this.progress = null;
    this.cancelling = false;
    this.jobId = `r2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const response = await api.uploadToR2(
        this.jobId,
        {
          root: `${this.projectDir}/dist`,
          destination,
          accountId: this.settings.accountId,
          accessKeyId: this.settings.accessKeyId,
          secretAccessKeyRef: { pluginId: R2_PUBLISH_PLUGIN_ID, key: SECRET_ACCESS_KEY },
          deleteStale: this.deleteStale[0]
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
        this.fail(failure.cancelled ? 'Cancelled. Upload again to send the rest.' : failure.error);
      }
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    } finally {
      this.jobId = '';
      build.release();
    }
  }

  private fail(message: string) {
    this.error = message;
    this.stage = 'failed';
  }
}

/**
 * Creates the built-in plugin that builds the current project and uploads it to Cloudflare R2
 * @param editor - The editor, whose build it runs
 */
export function createR2PublishPlugin(editor: Editor): EditorPlugin {
  let session: PublishSession | null = null;
  const publish = async (ctx: EditorPluginContext) => {
    if (session) {
      return;
    }
    if (!isDesktopApp() || !getDesktopAPI()?.publish) {
      await ctx.ui.message('Build and Upload to R2', 'Uploading to R2 needs the desktop app.');
      return;
    }
    const projectDir = getProjectDirectory(editor);
    if (!projectDir) {
      await ctx.ui.message(
        'Build and Upload to R2',
        'This project is kept in the editor storage rather than in a folder on disk. Export it and open the folder to upload it.'
      );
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
        'Build and Upload to R2',
        'Enter the account id and the keys of an R2 API token first: Project > Plugin Manager..., then Settings... of "Publish to Cloudflare R2".',
        460
      );
      return;
    }
    const state = (await ctx.system.getState<R2State>()) ?? {};
    session = new PublishSession(editor, ctx, projectDir, settings, state, await editor.getBuildOptions());
    try {
      await ctx.ui.openDialog<null>({
        id: 'publish-r2',
        title: 'Build and Upload to R2',
        width: 520,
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
    version: '1.0.0',
    description:
      'Adds Project > Build and Upload to R2..., which builds the current project and uploads the build to a Cloudflare R2 bucket, sending only the files that changed (desktop app).',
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
            label: 'Build and Upload to R2...',
            visible: () => isDesktopApp(),
            enabled: () => !!editor.currentProject && !session,
            action: () => void publish(ctx)
          }
        ]
      });
    }
  };
}
