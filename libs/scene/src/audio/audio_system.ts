import type { Nullable } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import { AudioBus } from './bus';
import { AudioClip } from './clip';
import type { SoundHandle } from './sound';
import { BufferSound } from './buffer_sound';
import { StreamSound } from './stream_sound';
import { MediaElementPool, StreamSourceCache } from './stream';
import { MusicPlayer } from './music';
import { AudioListener } from './listener';
import { SpatialVoice, resolveSpatialSettings } from './spatial_voice';
import type { ConcurrencySettings, ResolvedConcurrency } from './concurrency';
import { decideConcurrency, resolveConcurrency } from './concurrency';
import { SoundBank, applyCue, isSoundBankPath, parseSoundBank } from './sound_bank';
import type {
  AudioOptions,
  AudioState,
  AudioSystemEventMap,
  PlayOptions,
  SoundEndReason,
  StopOptions
} from './types';
import { warnUnsupported } from '../utility/unsupported';
import type { AssetManager } from '../asset/assetmanager';
import type { Camera } from '../camera/camera';

/** Buses the system starts with, under `Master` */
const DEFAULT_BUSES = ['Music', 'SFX', 'Ambient', 'Voice', 'UI'] as const;
/** Bus a sound plays through when none is given */
const DEFAULT_BUS = 'SFX';
/** Seconds after being asked to play beyond which a sound loaded on demand counts as late */
const LATE_START_WARNING = 0.1;
/** Events of a user interacting with the page that browsers let start audio after */
const ACTIVATION_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'touchend', 'keydown', 'click'] as const;
/** Seconds a sound may last at most for it not to start when out of range */
const ONE_SHOT_CULL_LENGTH = 1;

/**
 * Sounds of a concurrency group counting together: all of them, or those of one node.
 * @internal
 */
export interface ConcurrencyGroupState {
  settings: ResolvedConcurrency;
  members: Set<SoundHandle>;
  /** Wall clock time the last sound started at, seconds */
  lastPlayed: number;
}

type ConcurrencyDefinition = {
  settings: ResolvedConcurrency;
  /** The group of sounds attached to no node, or all sounds when not counted by node */
  shared: ConcurrencyGroupState;
  byOwner: WeakMap<object, ConcurrencyGroupState>;
};

type ResolvedAudioOptions = {
  enabled: boolean;
  maxVoices: number;
  muteWhenHidden: boolean;
  latencyHint: 'interactive' | 'balanced' | 'playback' | number;
  sampleRate: number | undefined;
  audioSession: 'auto' | 'ambient' | 'playback';
};

/**
 * Sound for the game: plays clips, mixes them through buses and fades them, reachable as
 * {@link Engine.audio}.
 *
 * @remarks
 * Built on the Web Audio API. Where it is missing, fails to start or is turned off with
 * {@link AudioOptions.enabled}, the system is {@link AudioSystem.available | unavailable}: every
 * method still works and does nothing, loading clips gives null and sounds end at once, so a
 * game runs the same without sound.
 *
 * Browsers only let a page play sound after the user interacts with it. Until then the state is
 * `locked`: the first click, tap or key press anywhere on the page unlocks it. Repeating sounds
 * asked for meanwhile wait and start then; one-shots are dropped, since they would come late
 * (see {@link PlayOptions.whenLocked}). {@link AudioSystemEventMap.blocked} tells a game when to
 * show a hint.
 *
 * Clips are decoded into memory before they play, which takes a moment: load the ones a scene
 * needs ahead with {@link AudioSystem.preload}. Music and long ambiences can stream instead
 * ({@link PlayOptions.stream}); {@link AudioSystem.music} plays music that way.
 *
 * Events of the system and of sounds are reported once a frame, after the frame has rendered.
 *
 * @public
 */
export class AudioSystem extends Observable<AudioSystemEventMap> {
  private readonly _getAssetManager: () => AssetManager;
  private readonly _findListenerCamera: () => Nullable<Camera>;
  private readonly _listener: AudioListener;
  private readonly _concurrency: Map<string, ConcurrencyDefinition>;
  private readonly _concurrencyWarned: Set<string>;
  private readonly _banks: Map<string, SoundBank>;
  private readonly _bankObjects: WeakMap<object, SoundBank>;
  private readonly _bankWarned: Set<string>;
  private readonly _buses: Map<string, AudioBus>;
  private readonly _master: AudioBus;
  private readonly _handles: Set<SoundHandle>;
  private readonly _voices: Set<SoundHandle>;
  private readonly _deferred: Set<SoundHandle>;
  private readonly _lateWarned: Set<string>;
  private readonly _decodeWarned: Set<string>;
  private readonly _streamWarned: Set<string>;
  /** Streamed sounds the browser refused to play, waiting for the user to interact */
  private readonly _mediaRetries: Set<StreamSound>;
  private readonly _streamSources: StreamSourceCache;
  private readonly _music: MusicPlayer;
  /** @internal */
  readonly _mediaPool: MediaElementPool;
  private _options: ResolvedAudioOptions;
  private _deferContext: boolean;
  private _initialized: boolean;
  private _context: Nullable<AudioContext>;
  private _state: AudioState;
  private _events: (() => void)[];
  private _everRunning: boolean;
  private _blockedReported: boolean;
  private _hiddenSuspend: boolean;
  private _unlockListening: boolean;
  private _visibilityListening: boolean;
  /** @internal */
  constructor(getAssetManager: () => AssetManager, findListenerCamera?: () => Nullable<Camera>) {
    super();
    this._getAssetManager = getAssetManager;
    this._findListenerCamera = findListenerCamera ?? (() => null);
    this._listener = new AudioListener();
    this._concurrency = new Map();
    this._concurrencyWarned = new Set();
    this._banks = new Map();
    this._bankObjects = new WeakMap();
    this._bankWarned = new Set();
    this._buses = new Map();
    this._master = new AudioBus(this, 'Master', null);
    this._buses.set('Master', this._master);
    for (const name of DEFAULT_BUSES) {
      this._buses.set(name, new AudioBus(this, name, this._master));
    }
    this._handles = new Set();
    this._voices = new Set();
    this._deferred = new Set();
    this._lateWarned = new Set();
    this._decodeWarned = new Set();
    this._streamWarned = new Set();
    this._mediaRetries = new Set();
    this._streamSources = new StreamSourceCache();
    this._mediaPool = new MediaElementPool();
    this._music = new MusicPlayer(this);
    this._options = {
      enabled: true,
      maxVoices: 32,
      muteWhenHidden: true,
      latencyHint: 'interactive',
      sampleRate: undefined,
      audioSession: 'auto'
    };
    this._deferContext = false;
    this._initialized = false;
    this._context = null;
    this._state = 'locked';
    this._events = [];
    this._everRunning = false;
    this._blockedReported = false;
    this._hiddenSuspend = false;
    this._unlockListening = false;
    this._visibilityListening = false;
  }
  /** Whether there is an audio output; false when Web Audio is missing, failed or turned off. */
  get available() {
    return this._state !== 'unavailable';
  }
  /** State of the output; see {@link AudioState}. */
  get state() {
    return this._state;
  }
  /**
   * Whether the output not running keeps sounds from being heard: some wait for it to run, or will
   * once loaded, or were dropped because of it. False while it runs and where there is no output.
   *
   * @remarks
   * A game may ask the player to click when this is true, as the loading screen of a build does:
   * the click starts the output, and the sounds waiting play then.
   */
  get heldBack(): boolean {
    if (this._state === 'running' || this._state === 'unavailable') {
      return false;
    }
    if (this._blockedReported || this._deferred.size > 0 || this._mediaRetries.size > 0) {
      return true;
    }
    for (const handle of this._handles) {
      if (handle.state === 'pending' && handle._wantsDeferral) {
        return true;
      }
    }
    return false;
  }
  /** The Web Audio context, for nodes of one's own; null while there is no audio output. */
  get context() {
    return this._context;
  }
  /**
   * Seconds on the clock sounds are scheduled with ({@link PlayOptions.when},
   * {@link SoundHandle.endTime}); it stands still while the output does not run.
   */
  get currentTime() {
    return this._context?.currentTime ?? 0;
  }
  /** Plays music one track at a time, crossfading between them */
  get music() {
    return this._music;
  }
  /** Where 3D sounds are heard from */
  get listener() {
    return this._listener;
  }
  /**
   * Defines a concurrency group, or changes its settings: sounds played with its name in
   * {@link PlayOptions.concurrency} count in it, and no more than its maximum play at once.
   * @param name - Name of the group
   * @param settings - How many sounds may play and which give way
   */
  defineConcurrency(name: string, settings?: ConcurrencySettings) {
    const resolved = resolveConcurrency(settings);
    const def = this._concurrency.get(name);
    if (def) {
      // Groups already counting take the new settings
      Object.assign(def.settings, resolved);
    } else {
      this._concurrency.set(name, {
        settings: resolved,
        shared: { settings: resolved, members: new Set(), lastPlayed: -Infinity },
        byOwner: new WeakMap()
      });
    }
  }
  /**
   * Gets the settings of a concurrency group.
   * @param name - Name of the group
   * @returns The settings, or null if no group of that name is defined
   */
  getConcurrency(name: string): Nullable<Readonly<ConcurrencySettings>> {
    const def = this._concurrency.get(name);
    return def ? { ...def.settings } : null;
  }
  /** The bus all others play into */
  get master() {
    return this._master;
  }
  /** Most sounds playing at once; when more are asked for, the least important give way. */
  get maxVoices() {
    return this._options.maxVoices;
  }
  set maxVoices(val: number) {
    this._options.maxVoices = Math.max(1, Math.floor(val) || 1);
  }
  /** Number of sounds playing, fading out included */
  get playingCount() {
    return this._voices.size;
  }
  /** Sounds that have not ended yet, waiting, paused or playing */
  get sounds(): SoundHandle[] {
    return [...this._handles];
  }
  /**
   * Gets a bus by name.
   * @param name - Name of the bus
   * @returns The bus, or null if there is none of that name
   */
  bus(name: string): Nullable<AudioBus> {
    return this._buses.get(name) ?? null;
  }
  /** All buses, `Master` first */
  get buses(): AudioBus[] {
    return [...this._buses.values()];
  }
  /**
   * Adds a bus.
   * @param name - Name of the bus, unique among buses
   * @param parent - Bus it plays into, by name or object. Default `Master`.
   * @returns The new bus, or the existing one of that name
   */
  createBus(name: string, parent: string | AudioBus = 'Master'): AudioBus {
    const existing = this._buses.get(name);
    if (existing) {
      console.warn(`[zephyr3d] Audio bus '${name}' exists already.`);
      return existing;
    }
    const parentBus = typeof parent === 'string' ? this._buses.get(parent) : parent;
    if (!parentBus) {
      throw new Error(`Audio bus '${parent}' does not exist.`);
    }
    const bus = new AudioBus(this, name, parentBus);
    this._buses.set(name, bus);
    if (this._context) {
      bus._attach(this._context);
    }
    return bus;
  }
  /**
   * Loads a clip, decoding it into memory, or gets it from the cache.
   * @param path - VFS path of an audio file
   * @returns The clip, or null if it cannot be loaded or decoded, or there is no audio output
   */
  async loadClip(path: string): Promise<Nullable<AudioClip>> {
    if (!this.ensureContext()) {
      return null;
    }
    return this._getAssetManager().fetchAudioClip(path);
  }
  /**
   * Gets a clip already loaded.
   * @param path - VFS path of an audio file
   * @returns The clip, or null if it is not loaded (yet)
   */
  getLoadedClip(path: string): Nullable<AudioClip> {
    return this._getAssetManager().getAudioClip(path);
  }
  /**
   * Drops a clip from the cache, so its memory can be freed once no sound plays it. Sound banks
   * holding it are dropped as well.
   * @param path - VFS path of an audio file
   * @returns true if it was in the cache
   */
  releaseClip(path: string) {
    for (const [bankPath, bank] of this._banks) {
      if (bank.source === path) {
        this._banks.delete(bankPath);
      }
    }
    return this._getAssetManager().releaseAudioClip(path);
  }
  /**
   * Drops a sound bank from the cache, so that it is read again the next time it is played, as
   * after its file was changed. Sounds playing from it go on; its audio file stays loaded.
   * @param path - VFS path of the bank
   * @returns true if it was in the cache
   */
  releaseBank(path: string) {
    this._bankWarned.delete(path);
    this._getAssetManager().invalidateAsset(path);
    return this._banks.delete(path);
  }
  /**
   * Loads clips ahead, so they play at once when asked to.
   * @param paths - VFS paths of audio files
   * @returns The clips in the same order, null for those that could not be loaded
   */
  async preload(paths: string[]): Promise<Nullable<AudioClip>[]> {
    return Promise.all(
      paths.map(async (path) =>
        isSoundBankPath(path) ? ((await this.loadBank(path))?.clip ?? null) : this.loadClip(path)
      )
    );
  }
  /**
   * Loads a sound bank (`.zsnd`) and decodes its audio file, or gets it from the cache.
   * @param path - VFS path of the bank
   * @returns The bank, or null if it cannot be loaded, its audio file cannot be decoded, or there
   *   is no audio output
   */
  async loadBank(path: string): Promise<Nullable<SoundBank>> {
    if (!this.ensureContext()) {
      return null;
    }
    const cached = this._banks.get(path);
    if (cached?.clip) {
      return cached;
    }
    let json: unknown;
    try {
      json = await this._getAssetManager().fetchJsonData(path);
    } catch (err) {
      this.warnBank(path, `cannot be read: ${err instanceof Error ? err.message : err}`);
      return null;
    }
    let bank = json && typeof json === 'object' ? (this._bankObjects.get(json) ?? null) : null;
    if (!bank) {
      bank = parseSoundBank(json, path);
      if (!bank) {
        this.warnBank(path, 'is not a sound bank');
        return null;
      }
      this._bankObjects.set(json as object, bank);
    }
    if (!bank.clip) {
      bank._setClip(await this.loadClip(bank.source));
      if (!bank.clip) {
        this.warnBank(path, `cannot load its audio file ${bank.source}`);
        return null;
      }
    }
    this._banks.set(path, bank);
    return bank;
  }
  /**
   * Gets a sound bank already loaded.
   * @param path - VFS path of the bank
   * @returns The bank, or null if it is not loaded (yet)
   */
  getLoadedBank(path: string): Nullable<SoundBank> {
    const bank = this._banks.get(path);
    return bank?.clip ? bank : null;
  }
  /**
   * Decodes the contents of an audio file into a clip, without caching it.
   * @param data - Contents of the file; left unchanged
   * @param name - Name of the clip, for messages
   * @returns The clip, or null if it cannot be decoded or there is no audio output
   */
  async decode(data: ArrayBuffer, name = ''): Promise<Nullable<AudioClip>> {
    const context = this.ensureContext();
    if (!context) {
      return null;
    }
    try {
      // Decoding takes the buffer over, which may be the one a file system keeps
      const buffer = await context.decodeAudioData(data.slice(0));
      return new AudioClip(buffer, name);
    } catch (err) {
      const key = name || '(unnamed)';
      if (!this._decodeWarned.has(key)) {
        this._decodeWarned.add(key);
        console.warn(`[zephyr3d] Cannot decode audio ${key}: ${err instanceof Error ? err.message : err}`);
      }
      return null;
    }
  }
  /**
   * Makes a clip of samples already decoded or generated.
   * @param buffer - The samples
   * @param name - Name of the clip, for messages
   */
  createClip(buffer: AudioBuffer, name = '') {
    return new AudioClip(buffer, name);
  }
  /**
   * Plays a clip, or a part of it.
   *
   * @remarks
   * A clip given by path plays once it is loaded; load it ahead with {@link AudioSystem.preload}
   * for it to play at once. If too many sounds play, the least important one gives way, or this
   * one does not start ({@link PlayOptions.priority}).
   *
   * A sound given a {@link PlayOptions.position} or attached to a node with
   * {@link PlayOptions.attachTo} is a 3D sound: it comes from that place, fading out with
   * distance from the {@link AudioSystem.listener}.
   *
   * @param source - The clip, a sound bank, or the VFS path of an audio file or sound bank
   *   (`.zsnd`); a part of a bank is chosen with {@link PlayOptions.cue}
   * @param options - How it plays
   * @returns A handle to control the sound and listen to its events
   */
  play(source: AudioClip | SoundBank | string, options?: PlayOptions): SoundHandle {
    const opts = options ?? {};
    if (source instanceof SoundBank || (typeof source === 'string' && isSoundBankPath(source))) {
      return this.playBank(source, opts);
    }
    const bus = this.resolveBus(opts.bus);
    if (typeof source === 'string' && opts.stream && this.canStream(source, opts)) {
      const stream = new StreamSound(this, bus, opts, source);
      stream._sourcePath = source;
      this.setupSpatial(stream, opts);
      if (!this.ensureContext()) {
        stream._dispose('unavailable');
        return stream;
      }
      this._handles.add(stream);
      const manager = this._getAssetManager();
      manager
        .locateAssetSource(source, 'audio')
        .then((path) => this._streamSources.acquire(manager.vfs, path))
        .then(
          (src) => stream._setSource(src),
          () => stream._setSource(null)
        );
      return stream;
    }
    const handle = new BufferSound(this, bus, opts);
    if (typeof source === 'string') {
      handle._sourcePath = source;
    }
    this.setupSpatial(handle, opts);
    if (!this.ensureContext()) {
      handle._dispose('unavailable');
      return handle;
    }
    this._handles.add(handle);
    if (typeof source !== 'string') {
      handle._setClip(source);
      return handle;
    }
    const loaded = this.getLoadedClip(source);
    if (loaded) {
      handle._setClip(loaded);
      return handle;
    }
    const requested = this.wallClock();
    this.loadClip(source).then(
      (clip) => {
        const delay = this.wallClock() - requested;
        if (clip && delay > LATE_START_WARNING && !handle.loop && !this._lateWarned.has(source)) {
          this._lateWarned.add(source);
          console.warn(
            `[zephyr3d] Sound ${source} started ${delay.toFixed(2)} s late because it was not loaded; load it ahead with AudioSystem.preload().`
          );
        }
        handle._setClip(clip);
      },
      () => handle._setClip(null)
    );
    return handle;
  }
  /**
   * Stops sounds.
   * @param options - Fade out first; only the sounds of a bus and the buses under it
   */
  stopAll(options?: StopOptions & { bus?: string | AudioBus }) {
    for (const handle of this.selectSounds(options?.bus)) {
      handle.stop(options);
    }
  }
  /**
   * Pauses sounds, for {@link AudioSystem.resumeAll} to resume them.
   * @param bus - Only the sounds of this bus and the buses under it
   */
  pauseAll(bus?: string | AudioBus) {
    for (const handle of this.selectSounds(bus)) {
      handle.pause();
    }
  }
  /**
   * Resumes paused sounds.
   * @param bus - Only the sounds of this bus and the buses under it
   */
  resumeAll(bus?: string | AudioBus) {
    for (const handle of this.selectSounds(bus)) {
      handle.resume();
    }
  }
  /**
   * Tries to start the output at once; it only works while handling a click, tap or key press,
   * or after the user interacted with the page before. The system also does this by itself on
   * the first interaction.
   * @returns Whether the output runs
   */
  async unlock(): Promise<boolean> {
    const context = this.ensureContext();
    if (!context) {
      return false;
    }
    if (context.state !== 'running') {
      this.kick(context);
    }
    try {
      await context.resume();
    } catch {
      // Not allowed yet
    }
    return context.state === 'running';
  }
  /** @internal Takes the settings of the application, before {@link AudioSystem._init} */
  _configure(options: Nullable<AudioOptions> | undefined, deferContext: boolean) {
    const o = options ?? {};
    this._options = {
      enabled: o.enabled ?? true,
      maxVoices: Math.max(1, Math.floor(o.maxVoices ?? 32) || 1),
      muteWhenHidden: o.muteWhenHidden ?? true,
      latencyHint: o.latencyHint ?? 'interactive',
      sampleRate: o.sampleRate,
      audioSession: o.audioSession ?? 'auto'
    };
    this._deferContext = deferContext;
  }
  /** @internal Starts the output, unless deferred until a sound needs it */
  _init() {
    if (this._initialized) {
      return;
    }
    this._initialized = true;
    if (!this._options.enabled) {
      this.setState('unavailable');
      return;
    }
    // Clips load through the asset manager, which may be asked before anything plays
    this._getAssetManager().audioDecoder = this.decodeForAssets;
    if (!this._deferContext) {
      this.ensureContext();
    }
  }
  /**
   * @internal Called once a frame after rendering: places 3D sounds and reports what happened
   * since the last frame
   * @param dt - Seconds since the last frame
   */
  _update(dt = 0) {
    if (this._context) {
      this._listener._update(dt, this._findListenerCamera);
      for (const handle of [...this._handles]) {
        if (handle._spatial) {
          handle._updateSpatial(this._listener, dt);
        }
      }
    }
    for (const handle of [...this._handles]) {
      handle._update();
    }
    if (this._events.length > 0) {
      // Events queued by listeners wait for the next frame
      const events = this._events;
      this._events = [];
      for (const event of events) {
        try {
          event();
        } catch (err) {
          console.error(err);
        }
      }
    }
  }
  /** @internal */
  _queue(event: () => void) {
    this._events.push(event);
  }
  /** @internal Takes a voice for a sound about to start, or refuses */
  _acquireVoice(handle: SoundHandle) {
    if (this._voices.has(handle)) {
      return true;
    }
    if (this._voices.size >= this._options.maxVoices) {
      const victim = this.selectVictim(handle);
      if (!victim) {
        return false;
      }
      victim._steal();
    }
    this._voices.add(handle);
    return true;
  }
  /** @internal */
  _releaseVoice(handle: SoundHandle) {
    this._voices.delete(handle);
  }
  /**
   * @internal Decides how a sound about to start plays: heard, unheard for now, or not at all
   * @param handle - The sound
   * @param realizing - Whether it plays unheard and is about to be heard again
   */
  _admit(
    handle: SoundHandle,
    realizing: boolean
  ): 'play' | 'virtual' | 'rejected' | 'inaudible' | 'disposed' {
    const spatial = handle._spatial;
    let canVirtualize = false;
    if (spatial) {
      if (!spatial.evaluate(this._listener, 0)) {
        return 'disposed';
      }
      canVirtualize = handle.loop && spatial.settings.virtualization !== 'disabled';
      if (!realizing && !spatial.audible()) {
        const duration = handle.duration;
        if (!handle.loop && duration > 0 && duration <= ONE_SHOT_CULL_LENGTH) {
          return 'inaudible';
        }
        if (canVirtualize && spatial.virtualizesOutOfRange) {
          return 'virtual';
        }
      }
    }
    if (!this.joinGroup(handle, realizing)) {
      return canVirtualize ? 'virtual' : 'rejected';
    }
    if (!this._acquireVoice(handle)) {
      this._leaveGroup(handle);
      return canVirtualize ? 'virtual' : 'rejected';
    }
    return 'play';
  }
  /** @internal The sound stops counting in its concurrency group */
  _leaveGroup(handle: SoundHandle) {
    const group = handle._group;
    if (group) {
      group.members.delete(handle);
      handle._group = null;
    }
  }
  /** @internal The sound waits for the output to run */
  _defer(handle: SoundHandle) {
    this._deferred.add(handle);
  }
  /** @internal */
  _undefer(handle: SoundHandle) {
    this._deferred.delete(handle);
    this._mediaRetries.delete(handle as StreamSound);
  }
  /** @internal The browser refused to play a streamed sound: the next interaction plays it */
  _retryOnInteraction(handle: StreamSound) {
    this._mediaRetries.add(handle);
    this.installUnlockListeners();
    if (!this._blockedReported) {
      this._blockedReported = true;
      this._queue(() => this.dispatchEvent('blocked'));
    }
  }
  /** @internal The sound ended */
  _forget(handle: SoundHandle) {
    this._handles.delete(handle);
  }
  /** @internal A sound could not start because the output waits for the user */
  _notifyBlocked() {
    if (this._state === 'locked' && !this._blockedReported) {
      this._blockedReported = true;
      this._queue(() => this.dispatchEvent('blocked'));
    }
  }
  /** @internal Ends all sounds and closes the output */
  _dispose(reason: SoundEndReason = 'disposed') {
    for (const handle of [...this._handles]) {
      handle._dispose(reason);
    }
    this.removeUnlockListeners();
    if (this._visibilityListening && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this._visibilityListening = false;
    }
    this._mediaRetries.clear();
    this._mediaPool.clear();
    this._streamSources.clear();
    const assetManager = this._getAssetManager();
    if (assetManager.audioDecoder === this.decodeForAssets) {
      assetManager.audioDecoder = null;
    }
    const context = this._context;
    this._context = null;
    if (context) {
      context.onstatechange = null;
      context.close().catch(() => {});
    }
    this.setState('unavailable');
  }
  private ensureContext(): Nullable<AudioContext> {
    if (this._context || this._state === 'unavailable') {
      return this._context;
    }
    if (!this._options.enabled) {
      this.setState('unavailable');
      return null;
    }
    const Ctor = typeof AudioContext !== 'undefined' ? AudioContext : null;
    if (!Ctor) {
      warnUnsupported('Sound', 'the Web Audio API', 'nothing is played');
      this.setState('unavailable');
      return null;
    }
    let context: AudioContext;
    try {
      context = new Ctor({
        latencyHint: this._options.latencyHint,
        ...(this._options.sampleRate ? { sampleRate: this._options.sampleRate } : {})
      });
    } catch (err) {
      console.warn(`[zephyr3d] Cannot start the audio output, nothing is played: ${err}`);
      this.setState('unavailable');
      return null;
    }
    this._context = context;
    // Parents come before their children in the map
    for (const bus of this._buses.values()) {
      bus._attach(context);
    }
    this._getAssetManager().audioDecoder = this.decodeForAssets;
    this.applyAudioSession();
    if (!this._visibilityListening && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this._visibilityListening = true;
    }
    context.onstatechange = () => this.syncState();
    this.syncState();
    if (this._state === 'locked') {
      // Locked was the state before there was a context, so it did not change
      this.installUnlockListeners();
    }
    if (context.state !== 'running') {
      // Runs at once if the user interacted with the page before
      context.resume().catch(() => {});
    }
    return context;
  }
  private readonly decodeForAssets = (data: ArrayBuffer, url: string) => this.decode(data, url);
  private syncState() {
    const context = this._context;
    if (!context) {
      return;
    }
    const s = context.state as string;
    let state: AudioState;
    if (s === 'running') {
      state = 'running';
    } else if (s === 'closed') {
      state = 'unavailable';
    } else if (s === 'interrupted') {
      state = 'interrupted';
    } else if (this._hiddenSuspend) {
      state = 'suspended';
    } else {
      state = this._everRunning ? 'interrupted' : 'locked';
    }
    this.setState(state);
  }
  private setState(state: AudioState) {
    if (state === this._state) {
      return;
    }
    this._state = state;
    this._queue(() => this.dispatchEvent('statechange', state));
    const running = state === 'running';
    for (const handle of [...this._handles]) {
      handle._outputStateChanged(running);
    }
    if (running) {
      if (this._mediaRetries.size === 0) {
        this.removeUnlockListeners();
      }
      this._blockedReported = false;
      if (!this._everRunning) {
        this._everRunning = true;
        this._queue(() => this.dispatchEvent('unlocked'));
      }
      for (const handle of [...this._deferred]) {
        this._deferred.delete(handle);
        handle._outputRunning();
      }
    } else if (state === 'locked' || state === 'interrupted') {
      this.installUnlockListeners();
    } else if (state === 'unavailable') {
      this.removeUnlockListeners();
      for (const handle of [...this._handles]) {
        handle._dispose('unavailable');
      }
    }
  }
  private installUnlockListeners() {
    if (this._unlockListening || typeof window === 'undefined') {
      return;
    }
    this._unlockListening = true;
    for (const type of ACTIVATION_EVENTS) {
      window.addEventListener(type, this.onActivation, { capture: true, passive: true });
    }
  }
  private removeUnlockListeners() {
    if (!this._unlockListening) {
      return;
    }
    this._unlockListening = false;
    for (const type of ACTIVATION_EVENTS) {
      window.removeEventListener(type, this.onActivation, { capture: true });
    }
  }
  private readonly onActivation = () => {
    const context = this._context;
    if (!context) {
      return;
    }
    // Elements first used now may play later without an interaction
    this._mediaPool.prime(context);
    if (context.state !== 'running') {
      if (typeof document === 'undefined' || !document.hidden) {
        this._hiddenSuspend = false;
      }
      this.kick(context);
      context.resume().catch(() => {});
    }
    if (this._mediaRetries.size > 0) {
      const retries = [...this._mediaRetries];
      this._mediaRetries.clear();
      this._blockedReported = false;
      for (const handle of retries) {
        handle._retryPlay();
      }
      if (context.state === 'running') {
        this.removeUnlockListeners();
      }
    }
  };
  /** Starts a silent source: some browsers only start the output from one started by the user */
  private kick(context: AudioContext) {
    try {
      const source = context.createBufferSource();
      source.buffer = context.createBuffer(1, 1, context.sampleRate);
      source.connect(context.destination);
      source.onended = () => source.disconnect();
      source.start();
    } catch {
      // Nothing to do
    }
  }
  private readonly onVisibilityChange = () => {
    const context = this._context;
    if (!context) {
      return;
    }
    if (document.hidden) {
      if (this._options.muteWhenHidden && context.state === 'running') {
        this._hiddenSuspend = true;
        context.suspend().catch(() => {});
      }
    } else if (this._hiddenSuspend) {
      this._hiddenSuspend = false;
      // Should the browser want an interaction to resume, the next one does it
      this.installUnlockListeners();
      context.resume().catch(() => {});
    }
  };
  private applyAudioSession() {
    const session = this._options.audioSession;
    const nav = (typeof navigator !== 'undefined' ? navigator : null) as Nullable<
      Navigator & { audioSession?: { type: string } }
    >;
    if (session !== 'auto' && nav?.audioSession) {
      try {
        nav.audioSession.type = session;
      } catch {
        // Not supported
      }
    }
  }
  /** Whether a sound asked to stream can, warning once when it is decoded instead */
  private canStream(path: string, options: PlayOptions) {
    if (this.getLoadedClip(path)) {
      // In memory already
      return false;
    }
    let reason = '';
    if (
      options.offset !== undefined ||
      options.duration !== undefined ||
      options.loopStart !== undefined ||
      options.loopEnd !== undefined
    ) {
      reason = 'streamed sounds play whole files only';
    } else if (/\.(webm|weba)$/i.test(this._getAssetManager().vfs.resolvePath(path))) {
      // Some browsers play WebM elements past the audio graph, out of reach of buses and fades
      reason = 'WebM files do not stream through the audio graph in every browser';
    }
    if (reason) {
      if (!this._streamWarned.has(path)) {
        this._streamWarned.add(path);
        console.warn(`[zephyr3d] ${path} is decoded instead of streamed: ${reason}.`);
      }
      return false;
    }
    return true;
  }
  private setupSpatial(handle: SoundHandle, options: PlayOptions) {
    if (options.attachTo || options.position) {
      handle._spatial = new SpatialVoice(
        resolveSpatialSettings(options),
        options.attachTo ?? null,
        options.position ?? null
      );
    }
  }
  private playBank(source: SoundBank | string, options: PlayOptions): SoundHandle {
    const handle = new BufferSound(this, this.resolveBus(options.bus), options);
    handle._sourcePath = source instanceof SoundBank ? source.path : source;
    this.setupSpatial(handle, options);
    if (!this.ensureContext()) {
      handle._dispose('unavailable');
      return handle;
    }
    this._handles.add(handle);
    const start = (bank: Nullable<SoundBank>) => {
      if (!bank?.clip) {
        handle._setClip(null);
        return;
      }
      const name = options.cue;
      if (name) {
        const cue = bank.getCue(name);
        if (!cue) {
          this.warnBank(`${bank.path}#${name}`, 'has no such cue');
          handle._setClip(null);
          return;
        }
        const merged = applyCue(options, cue);
        handle._reconfigure(merged, this.resolveBus(merged.bus), cue.volume ?? 1);
      }
      handle._setClip(bank.clip);
    };
    const path = source instanceof SoundBank ? source.path : source;
    const loaded = source instanceof SoundBank && source.clip ? source : this.getLoadedBank(path);
    if (loaded) {
      start(loaded);
    } else {
      this.loadBank(path).then(start, () => start(null));
    }
    return handle;
  }
  private warnBank(key: string, message: string) {
    if (!this._bankWarned.has(key)) {
      this._bankWarned.add(key);
      console.warn(`[zephyr3d] Sound bank ${key} ${message}.`);
    }
  }
  /** Adds a sound about to start to its concurrency group, unless the group refuses it */
  private joinGroup(handle: SoundHandle, realizing: boolean) {
    const name = handle._concurrencyName;
    if (!name) {
      return true;
    }
    const def = this._concurrency.get(name);
    if (!def) {
      if (!this._concurrencyWarned.has(name)) {
        this._concurrencyWarned.add(name);
        console.warn(
          `[zephyr3d] Concurrency group '${name}' is not defined; define it with AudioSystem.defineConcurrency().`
        );
      }
      return true;
    }
    const settings = def.settings;
    const owner = settings.limitToOwner ? (handle._spatial?.node ?? null) : null;
    let group = def.shared;
    if (owner) {
      group = def.byOwner.get(owner) ?? { settings, members: new Set(), lastPlayed: -Infinity };
      def.byOwner.set(owner, group);
    }
    const now = this.wallClock();
    if (settings.retriggerTime > 0 && now - group.lastPlayed < settings.retriggerTime) {
      return false;
    }
    group.lastPlayed = now;
    const entry = (h: SoundHandle) => ({
      distanceSq: h._spatial?.distanceSq ?? 0,
      order: h._startOrder,
      priority: h._priority,
      volume: h.heardVolume,
      handle: h
    });
    const incoming = entry(handle);
    if (!realizing) {
      // Newer than all others
      incoming.order = Number.MAX_SAFE_INTEGER;
    }
    const result = decideConcurrency(settings, [...group.members].map(entry), incoming, realizing);
    if (!result.admit) {
      return false;
    }
    for (const e of result.evict) {
      e.handle._steal();
    }
    group.members.add(handle);
    handle._group = group;
    return true;
  }
  private resolveBus(bus: string | AudioBus | undefined): AudioBus {
    if (bus instanceof AudioBus) {
      return bus;
    }
    const found = this._buses.get(bus ?? DEFAULT_BUS);
    if (!found) {
      console.warn(`[zephyr3d] Audio bus '${bus}' does not exist, playing through ${DEFAULT_BUS}.`);
      return this._buses.get(DEFAULT_BUS)!;
    }
    return found;
  }
  private selectSounds(bus: string | AudioBus | undefined) {
    const target = bus === undefined ? null : this.resolveBus(bus);
    return [...this._handles].filter((handle) => !target || handle.bus.isUnder(target));
  }
  /**
   * The sound to give way to a new one: one fading out already, else the least important, the
   * oldest among equals; none if all are more important than the new one.
   */
  private selectVictim(incoming: SoundHandle): Nullable<SoundHandle> {
    let victim: Nullable<SoundHandle> = null;
    for (const handle of this._voices) {
      if (!victim) {
        victim = handle;
        continue;
      }
      const a = handle.state === 'stopping';
      const b = victim.state === 'stopping';
      if (a !== b) {
        if (a) {
          victim = handle;
        }
        continue;
      }
      if (
        handle._priority < victim._priority ||
        (handle._priority === victim._priority && handle._startOrder < victim._startOrder)
      ) {
        victim = handle;
      }
    }
    if (victim && victim.state !== 'stopping' && victim._priority > incoming._priority) {
      return null;
    }
    return victim;
  }
  private wallClock() {
    return typeof performance !== 'undefined' ? performance.now() * 0.001 : Date.now() * 0.001;
  }
}
