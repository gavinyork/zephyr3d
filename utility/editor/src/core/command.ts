/** Who issued a command: a person in the editor UI, or an agent over MCP */
export type CommandOrigin = 'user' | 'agent';

export abstract class Command<T = void> {
  protected _desc: string;
  private _origin: CommandOrigin;
  constructor(desc?: string) {
    this._desc = desc ?? '';
    this._origin = 'user';
  }
  getDesc() {
    return this._desc;
  }
  setDesc(desc: string): this {
    this._desc = desc;
    return this;
  }
  /** Who issued the command, set by the command manager when the command runs */
  get origin(): CommandOrigin {
    return this._origin;
  }
  set origin(origin: CommandOrigin) {
    this._origin = origin;
  }
  abstract execute(): Promise<T>;
  abstract undo(): Promise<void>;
  /** Releases what the command holds on to, once it has left the undo history for good */
  dispose(): void {}
}

/** An entry of the undo history as {@link CommandManager.history} lists it */
export type CommandHistoryEntry = {
  desc: string;
  origin: CommandOrigin;
  /** Whether the command is in effect (undoable) or undone (redoable) */
  done: boolean;
};

type CommandGroup = {
  token: number;
  desc: string;
  commands: Command<any>[];
};

export class CommandManager {
  private _undoStack: Command<any>[];
  private _current: number;
  private _pending: Promise<void>;
  private _activeTaskCount: number;
  private _agentDepth: number;
  private _group: CommandGroup | null;
  private _nextGroupToken: number;
  private _revision: number;
  constructor() {
    this._undoStack = [];
    this._current = 0;
    this._pending = Promise.resolve();
    this._activeTaskCount = 0;
    this._agentDepth = 0;
    this._group = null;
    this._nextGroupToken = 1;
    this._revision = 0;
  }
  /** Another number after every command that was executed, undone or redone */
  get revision() {
    return this._revision;
  }
  clear() {
    for (const command of this._undoStack) {
      command.dispose();
    }
    for (const command of this._group?.commands ?? []) {
      command.dispose();
    }
    this._undoStack = [];
    this._current = 0;
    this._pending = Promise.resolve();
    this._activeTaskCount = 0;
    this._group = null;
  }
  get busy() {
    return this._activeTaskCount > 0;
  }
  /**
   * Runs a task as an agent: commands executed while it runs are marked as the agent's, which
   * {@link CommandManager.history} reports and agent undo stops at. Edits made in the UI while an
   * agent call is in flight are marked as the agent's too.
   */
  async runAsAgent<T>(task: () => Promise<T>): Promise<T> {
    this._agentDepth++;
    try {
      return await task();
    } finally {
      this._agentDepth--;
    }
  }
  async execute<T>(command: Command<T>): Promise<T> {
    const origin: CommandOrigin = this._agentDepth > 0 ? 'agent' : 'user';
    const group = this._group;
    return this.enqueue(async () => {
      const result = await command.execute();
      command.origin = origin;
      if (group && group === this._group) {
        group.commands.push(command);
      } else {
        this.push(command);
      }
      return result;
    });
  }
  /**
   * Collects the commands executed from now on until {@link CommandManager.endGroup} into one
   * undo step. Groups do not nest. Returns the token endGroup takes.
   */
  beginGroup(desc: string): number {
    if (this._group) {
      throw new Error(`A command group is already open: ${this._group.desc}`);
    }
    const token = this._nextGroupToken++;
    this._group = { token, desc, commands: [] };
    return token;
  }
  /** The description of the open command group, null when none is open */
  get openGroup(): string | null {
    return this._group?.desc ?? null;
  }
  /**
   * Closes the group beginGroup opened. Commit pushes its commands as one undo step; otherwise
   * they are undone, newest first, and dropped. Resolves to the number of commands the group
   * held, or -1 when the token names no open group (the history was cleared meanwhile).
   */
  async endGroup(token: number, commit: boolean): Promise<number> {
    return this.enqueue(async () => {
      const group = this._group;
      if (!group || group.token !== token) {
        return -1;
      }
      this._group = null;
      const commands = group.commands;
      if (commit) {
        if (commands.length === 1) {
          this.push(commands[0]);
        } else if (commands.length > 1) {
          const composite = new CompositeCommand(group.desc, commands);
          composite.origin = commands.every((command) => command.origin === 'agent') ? 'agent' : 'user';
          this.push(composite);
        }
      } else {
        try {
          for (let i = commands.length - 1; i >= 0; i--) {
            await commands[i].undo();
          }
        } finally {
          for (const command of commands) {
            command.dispose();
          }
        }
      }
      return commands.length;
    });
  }
  getUndoCommand(): Command {
    return this._current > 0 ? this._undoStack[this._current - 1] : null;
  }
  getRedoCommand(): Command {
    return this._current < this._undoStack.length ? this._undoStack[this._current] : null;
  }
  /** The undo history, oldest first */
  history(): CommandHistoryEntry[] {
    return this._undoStack.map((command, index) => ({
      desc: command.getDesc(),
      origin: command.origin,
      done: index < this._current
    }));
  }
  /** Undoes the newest command in effect; resolves to it, or null when there is none */
  async undo(): Promise<Command<any> | null> {
    return this.enqueue(async () => {
      if (this._current <= 0) {
        return null;
      }
      const command = this._undoStack[--this._current];
      await command.undo();
      return command;
    });
  }
  /** Redoes the oldest undone command; resolves to it, or null when there is none */
  async redo(): Promise<Command<any> | null> {
    return this.enqueue(async () => {
      if (this._current >= this._undoStack.length) {
        return null;
      }
      const command = this._undoStack[this._current++];
      await command.execute();
      return command;
    });
  }
  private push(command: Command<any>) {
    for (const dropped of this._undoStack.splice(this._current)) {
      dropped.dispose();
    }
    this._undoStack.push(command);
    this._current++;
  }
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    let run: Promise<T> | null = null;
    const next = this._pending.then(() => {
      this._activeTaskCount++;
      run = task().finally(() => {
        this._revision++;
        this._activeTaskCount = Math.max(0, this._activeTaskCount - 1);
      });
      return run.then(
        () => undefined,
        () => undefined
      );
    });
    this._pending = next;
    return next.then(() => run!);
  }
}

export class CompositeCommand extends Command<any[]> {
  private readonly _commands: Command<any>[];
  constructor(desc: string, commands: Command<any>[]) {
    super(desc);
    this._commands = commands;
  }
  get commands() {
    return this._commands;
  }
  async execute(): Promise<any[]> {
    const result: any[] = [];
    for (const command of this._commands) {
      result.push(await command.execute());
    }
    return result;
  }
  async undo(): Promise<void> {
    for (let i = this._commands.length - 1; i >= 0; i--) {
      await this._commands[i].undo();
    }
  }
  dispose(): void {
    for (const command of this._commands) {
      command.dispose();
    }
  }
}
