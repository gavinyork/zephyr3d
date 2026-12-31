export type DesktopFSScope = 'meta' | 'system' | `project:${string}`;

export type DesktopFSReadOptions = {
  encoding?: 'utf8' | 'binary' | 'base64';
  offset?: number;
  length?: number;
};

export type DesktopFSWriteOptions = {
  encoding?: 'utf8' | 'binary' | 'base64';
  append?: boolean;
  create?: boolean;
};

export type DesktopFSMoveOptions = {
  overwrite?: boolean;
};

export type DesktopFSListOptions = {
  recursive?: boolean;
};

export type DesktopDirectoryPickOptions = {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
};

export type DesktopFilePickFilter = {
  name: string;
  extensions: string[];
};

export type DesktopFilePickOptions = {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: DesktopFilePickFilter[];
};

export type DesktopFileMetadata = {
  name: string;
  path: string;
  size: number;
  type: 'file' | 'directory';
  created: string;
  modified: string;
};

export type DesktopPickedFile = {
  name: string;
  path: string;
  size: number;
  mimeType: string;
  dataBase64: string;
};

export type DesktopFileStat = {
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  created: string;
  modified: string;
  accessed?: string;
};

export type DesktopFSChangeEvent = {
  watchId: string;
  scope: DesktopFSScope;
  path: string;
  type: 'created' | 'deleted' | 'moved' | 'modified';
  itemType: 'file' | 'directory';
};

export type DesktopMcpSettings = {
  enabled: boolean;
  port: number;
  running: boolean;
  url: string;
};

export type DesktopLlmProvider = 'openai' | 'anthropic' | 'custom';

export type DesktopLlmSettings = {
  provider: DesktopLlmProvider;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  /** False when OS-level secret encryption is unavailable and keys fall back to plaintext storage. */
  apiKeyStorageSecure?: boolean;
  temperature: number;
  maxOutputTokens: number;
  maxToolSteps: number | null;
  toolCalling: boolean;
  requireToolApproval: boolean;
};

export type DesktopGlobalSettings = {
  mcp: DesktopMcpSettings | null;
  defaultRHI: 'webgpu' | 'webgl2';
  llm: DesktopLlmSettings | null;
};

export type DesktopAssistantSessionSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  active: boolean;
  scopeId: string | null;
};

export type DesktopAssistantAttachment = {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
};

export type DesktopAssistantMessage = {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  attachments?: DesktopAssistantAttachment[];
  createdAt: string;
  status?: 'pending' | 'complete' | 'error';
  /** Injected by the assistant runtime (e.g. tool screenshot fed back to the model), not typed by the user. */
  synthetic?: boolean;
  /** OpenAI-style tool calls issued by this assistant message (persisted for context replay). */
  toolCalls?: {
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }[];
  /** For tool-role messages: the tool call this message responds to. */
  toolCallId?: string;
  /** For tool-role messages: the tool name that produced this result. */
  toolName?: string;
};

export type DesktopAssistantEvent =
  | {
      type: 'session_updated';
      session: DesktopAssistantSessionSummary;
    }
  | {
      type: 'session_deleted';
      sessionId: string;
      scopeId: string | null;
    }
  | {
      type: 'message_started';
      sessionId: string;
      message: DesktopAssistantMessage;
    }
  | {
      type: 'message_delta';
      sessionId: string;
      messageId: string;
      delta: string;
      content: string;
    }
  | {
      type: 'message_completed';
      sessionId: string;
      messageId: string;
      content: string;
      status: 'pending' | 'complete' | 'error';
    }
  | {
      type: 'message_added';
      sessionId: string;
      message: DesktopAssistantMessage;
    }
  | {
      type: 'tool_call_approval_requested';
      sessionId: string;
      callId: string;
      tool: string;
      args: unknown;
    }
  | {
      type: 'tool_call_approval_resolved';
      sessionId: string;
      callId: string;
      approved: boolean;
    }
  | {
      type: 'tool_call_started';
      sessionId: string;
      callId: string;
      tool: string;
      args: unknown;
    }
  | {
      type: 'tool_call_finished';
      sessionId: string;
      callId: string;
      tool: string;
      result: unknown;
      isError: boolean;
    }
  | {
      type: 'run_state';
      sessionId: string;
      active: boolean;
      error?: string | null;
    };

export type ZephyrEditorDesktopAPI = {
  platform: string;
  versions: {
    electron?: string;
    chrome?: string;
    node?: string;
  };
  fs: {
    makeDirectory(scope: DesktopFSScope, path: string, recursive?: boolean): Promise<void>;
    revealPath(scope: DesktopFSScope, path: string): Promise<void>;
    getDefaultProjectDirectory?(): Promise<string>;
    pickDirectory(options?: DesktopDirectoryPickOptions): Promise<string | null>;
    pickFile(options?: DesktopFilePickOptions): Promise<DesktopPickedFile | null>;
    readDirectory(
      scope: DesktopFSScope,
      path: string,
      options?: DesktopFSListOptions
    ): Promise<DesktopFileMetadata[]>;
    /** trash: into the system trash instead of for good */
    deleteDirectory(scope: DesktopFSScope, path: string, recursive?: boolean, trash?: boolean): Promise<void>;
    readFile(
      scope: DesktopFSScope,
      path: string,
      options?: DesktopFSReadOptions
    ): Promise<ArrayBuffer | string>;
    writeFile(
      scope: DesktopFSScope,
      path: string,
      data: ArrayBuffer | string,
      options?: DesktopFSWriteOptions
    ): Promise<void>;
    deleteFile(scope: DesktopFSScope, path: string, trash?: boolean): Promise<void>;
    exists(scope: DesktopFSScope, path: string): Promise<boolean>;
    stat(scope: DesktopFSScope, path: string): Promise<DesktopFileStat>;
    move(
      scope: DesktopFSScope,
      sourcePath: string,
      targetPath: string,
      options?: DesktopFSMoveOptions
    ): Promise<void>;
    deleteScope(scope: DesktopFSScope): Promise<void>;
    watch(scope: DesktopFSScope, path?: string): Promise<string>;
    unwatch(watchId: string): Promise<void>;
    onChange(listener: (event: DesktopFSChangeEvent) => void): () => void;
  };
  settings: {
    getGlobalSettings(): Promise<DesktopGlobalSettings>;
    saveGlobalSettings(settings: Partial<DesktopGlobalSettings>): Promise<DesktopGlobalSettings>;
    copyMcpServiceUrl(): Promise<string>;
    toggleDevTools(): Promise<boolean>;
    setLlmApiKey(provider: DesktopLlmProvider, apiKey: string): Promise<boolean>;
    clearLlmApiKey(provider: DesktopLlmProvider): Promise<boolean>;
    /**
     * Secret settings of plugins, kept encrypted by the main process like the LLM API keys.
     * Absent from desktop builds older than them.
     */
    setPluginSecret?(pluginId: string, key: string, value: string): Promise<boolean>;
    /** Clears one secret of a plugin, or all of them without a key */
    clearPluginSecret?(pluginId: string, key?: string): Promise<boolean>;
    getPluginSecrets?(pluginId: string): Promise<Record<string, string>>;
    getPluginSecretStatus?(pluginId: string): Promise<DesktopPluginSecretStatus>;
    createAssistantSession(title?: string, scopeId?: string | null): Promise<DesktopAssistantSessionSummary>;
    listAssistantSessions(scopeId?: string | null): Promise<DesktopAssistantSessionSummary[]>;
    getAssistantSessionMessages(
      sessionId: string,
      scopeId?: string | null
    ): Promise<DesktopAssistantMessage[]>;
    sendAssistantMessage(
      sessionId: string,
      content: string,
      attachments?: DesktopAssistantAttachment[],
      scopeId?: string | null
    ): Promise<DesktopAssistantMessage>;
    cancelAssistantRun(sessionId: string, scopeId?: string | null): Promise<boolean>;
    approveAssistantToolCall(sessionId: string, callId: string, scopeId?: string | null): Promise<boolean>;
    rejectAssistantToolCall(sessionId: string, callId: string, scopeId?: string | null): Promise<boolean>;
    renameAssistantSession(
      sessionId: string,
      title: string,
      scopeId?: string | null
    ): Promise<DesktopAssistantSessionSummary>;
    deleteAssistantSession(sessionId: string, scopeId?: string | null): Promise<boolean>;
    readClipboardImage(): Promise<{ mimeType: string; dataBase64: string } | null>;
    listLlmModels(provider: DesktopLlmProvider, baseUrl: string): Promise<string[]>;
    onAssistantEvent(listener: (event: DesktopAssistantEvent) => void): () => void;
  };
  preview?: {
    /** Console output of the play preview window, forwarded by the main process. */
    onLog(listener: (entry: { level: string; message: string }) => void): () => void;
    /** Number of preview windows open, whenever one opens or closes. */
    onStateChanged?(listener: (state: { open: number }) => void): () => void;
  };
  /** The play window of the MCP play tools; absent from desktop builds older than it */
  play?: {
    /**
     * Opens the play window on a preview page URL of this editor, closing the one open before.
     * @param options - Content size of the window; `show: false` keeps it hidden (headless editor);
     *   `audible: true` lets it be heard, it is muted otherwise
     */
    open(options: {
      url: string;
      width: number;
      height: number;
      show: boolean;
      audible?: boolean;
    }): Promise<{ ok: boolean; err?: string }>;
    /** Closes the play window; `closed` is false when none was open */
    close(): Promise<{ closed: boolean }>;
  };
  /** Checking builds; absent from desktop builds older than it */
  build?: {
    /**
     * Runs the build in the dist folder of a project in a hidden window until its startup scene
     * is on screen, it fails to start or `timeoutMs` passes, and reports what it logged.
     * @param options - `scope` is the file system scope of the project
     */
    check(options: {
      scope: DesktopFSScope;
      timeoutMs: number;
      width?: number;
      height?: number;
    }): Promise<DesktopBuildCheckResult>;
  };
  /** Publishing a build or a folder; absent from desktop builds older than it */
  publish?: {
    /**
     * Uploads a local folder to a Cloudflare R2 bucket, skipping the files it already holds.
     * @param jobId - Chosen by the caller, to cancel the upload with
     */
    uploadToR2(
      jobId: string,
      options: DesktopR2UploadOptions,
      onProgress?: (progress: DesktopR2UploadProgress) => void
    ): Promise<DesktopR2UploadResponse>;
    cancel(jobId: string): Promise<void>;
  };
  headless?: {
    reportResult(payload: DesktopHeadlessResult): Promise<void>;
  };
};

export type DesktopPluginSecretStatus = {
  /** False where the system offers no encryption and secrets are only encoded */
  secure: boolean;
  /** Keys of the secrets that are set */
  configured: string[];
};

export type DesktopR2UploadOptions = {
  /** Absolute path of the folder to upload */
  root: string;
  /** "bucket" or "bucket/folder/..." */
  destination: string;
  accountId: string;
  accessKeyId: string;
  /** Plugin secret holding the secret access key, read by the main process so it stays out of the page */
  secretAccessKeyRef: { pluginId: string; key: string };
  /** Paths under root to upload, "/"-separated; every file under it when absent */
  files?: string[];
  /** Text files made for the upload rather than read from disk, by path under root */
  extraFiles?: { path: string; content: string }[];
  /**
   * Pack the files into one zip archive of this file name and upload that into the folder
   * instead; deleteStale does not apply to it
   */
  archive?: string;
  /** Delete the objects under the folder that the upload does not have */
  deleteStale?: boolean;
};

export type DesktopR2UploadProgress = {
  jobId: string;
  /** 'compress' packs the archive: done and total count files, bytesDone and bytesTotal their bytes */
  phase: 'scan' | 'compress' | 'list' | 'compare' | 'upload' | 'delete';
  done: number;
  total: number;
  bytesDone?: number;
  bytesTotal?: number;
  unchanged?: number;
  file?: string;
};

export type DesktopR2UploadResult = {
  bucket: string;
  prefix: string;
  files: number;
  uploaded: number;
  unchanged: number;
  deleted: number;
  bytes: number;
  failures: string[];
  seconds: number;
  /**
   * The archive uploaded, when the files were packed into one: its size, that of the files in it,
   * and the unfinished uploads of it earlier attempts left, dropped
   */
  archive?: { name: string; size: number; sourceBytes: number; dropped: number };
};

export type DesktopR2UploadResponse =
  | { ok: true; result: DesktopR2UploadResult }
  | { ok: false; cancelled: boolean; error: string };

/** A message a build logged while it was checked */
export type DesktopBuildCheckMessage = { message: string; source: string | null; line: number | null };

/** What checking a build found; err is set when it could not be checked */
export type DesktopBuildCheckResult = {
  /**
   * `started`: the startup scene was drawn; `failed`: it threw while starting or the page did
   * not load; `crashed`: the page's process died; `timeout`: none of these in time
   */
  status?: 'started' | 'failed' | 'crashed' | 'timeout';
  /** Milliseconds from loading the page to the startup scene drawn */
  startedMs?: number | null;
  elapsedMs?: number;
  /** What the splash screen showed when starting failed */
  startupMessage?: string | null;
  crashReason?: string | null;
  loadFailure?: string | null;
  errors?: DesktopBuildCheckMessage[];
  warnings?: DesktopBuildCheckMessage[];
  /** Files of the build the page asked for and did not find */
  missingFiles?: string[];
  err: string | null;
};

/** Result payload reported by the renderer at the end of a one-shot headless run. */
export type DesktopHeadlessResult =
  | { ok: true; width: number; height: number; dataUrl: string }
  | { ok: false; error: string };

declare global {
  interface Window {
    zephyrEditorDesktop?: ZephyrEditorDesktopAPI;
  }
}

export function getDesktopAPI() {
  return globalThis.window?.zephyrEditorDesktop ?? null;
}

export function isDesktopApp() {
  return !!getDesktopAPI();
}
