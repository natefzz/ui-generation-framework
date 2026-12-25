/**
 * Fine-grained classification of tool calls.
 *
 * `toolStyle` in Timeline groups by tool (terminal / file_editor / browser_*).
 * This module adds a second level: which shell command a terminal call runs,
 * which sub-command a file_editor call uses, which browser action was taken.
 *
 * Pure functions only, derived from `Span.tool` and `Span.args`.
 */

export type OpCategory =
  | 'nav' // cd, pwd
  | 'list' // ls, tree, find
  | 'fs' // mkdir, rm, mv, cp, touch, chmod, ln
  | 'read' // cat, head, tail, wc, less
  | 'write' // cat > f, echo >> f, sed -i, tee
  | 'search' // grep, rg
  | 'text' // sed, awk, sort, tr, echo, printf
  | 'pkg' // npm, npx, bun, yarn, pnpm, pip, uv
  | 'vcs' // git
  | 'exec' // python, node, bash, make, tsc, vite
  | 'net' // curl, wget
  | 'proc' // ps, kill, lsof, sleep
  | 'view' // file_editor view
  | 'create' // file_editor create
  | 'edit' // file_editor str_replace / insert
  | 'undo' // file_editor undo_edit
  | 'browser'
  | 'other';

/** Role of a command inside a terminal call */
export type OpRole =
  | 'main' // does the work; shown as a label
  | 'aux' // helper such as cd / echo
  | 'pipe'; // filter after a single `|`, such as `| tail`

export type OpRange = {
  /** UTF-16 offsets into `Span.args`: args.slice(start, end) === name */
  start: number;
  end: number;
  name: string;
  role: OpRole;
};

export type Op = {
  /** Primary operation, e.g. `mkdir`, `npm`, `str_replace`, `click` */
  op: string;
  category: OpCategory;
  /** Every command found in a terminal call, in order (deduplicated) */
  all: string[];
  /**
   * Meaningful operations in order (deduplicated): helpers such as cd / echo
   * and pipe filters such as `| tail` are left out. Used for the labels.
   */
  ops: string[];
  /**
   * Where each command name sits in `args`, for highlighting.
   * `ops` is exactly the unique names of the `main` ranges.
   */
  ranges: OpRange[];
};

export const CATEGORY_LABEL: Record<OpCategory, string> = {
  nav: 'Navigate',
  list: 'List',
  fs: 'Filesystem',
  read: 'Read',
  write: 'Write',
  search: 'Search',
  text: 'Text',
  pkg: 'Package',
  vcs: 'git',
  exec: 'Exec',
  net: 'Network',
  proc: 'Process',
  view: 'View',
  create: 'Create',
  edit: 'Edit',
  undo: 'Undo',
  browser: 'Browser',
  other: 'Other',
};

const COMMAND_CATEGORY: Record<string, OpCategory> = {};
function reg(category: OpCategory, names: string) {
  for (const n of names.split(/\s+/)) if (n) COMMAND_CATEGORY[n] = category;
}
reg('nav', 'cd pwd pushd popd');
reg('list', 'ls tree find fd du df stat file');
reg('fs', 'mkdir rm rmdir mv cp touch chmod chown ln tar unzip zip');
reg('read', 'cat head tail less more wc diff');
reg('search', 'grep egrep rg ag');
reg('text', 'sed awk sort uniq tr cut tee xargs echo printf jq');
reg('pkg', 'npm npx bun bunx yarn pnpm pip pip3 uv poetry');
reg('vcs', 'git gh');
reg('exec', 'python python3 node deno bash sh zsh make tsc vite eslint pytest');
reg('net', 'curl wget');
reg('proc', 'ps kill pkill lsof sleep timeout nohup');

/** Helper commands that rarely carry the intent of a compound command. */
const AUXILIARY = new Set([
  'cd',
  'pwd',
  'echo',
  'printf',
  'true',
  'set',
  'export',
  'source',
  '.',
  'sleep',
  'wait',
]);

const SHELL_COMMAND_PREFIXES = new Set(['if', 'elif', 'then', 'else', 'while', 'until', 'do']);
const SHELL_SYNTAX_SEGMENTS = new Set(['for', 'select', 'case', 'done', 'fi', 'esac']);

const FILE_EDITOR_CATEGORY: Record<string, OpCategory> = {
  view: 'view',
  create: 'create',
  str_replace: 'edit',
  insert: 'edit',
  undo_edit: 'undo',
};

// ---------------------------------------------------------------------------
// shell parsing
// ---------------------------------------------------------------------------

/**
 * Split a shell command line on `&&`, `||`, `;`, `|`, `&` and newlines,
 * ignoring separators inside single or double quotes. Not a full shell
 * parser, just good enough to find the command name of each segment.
 */
export function splitShell(cmd: string): string[] {
  return splitShellSegments(cmd).map((s) => s.text);
}

export type ShellSegment = {
  text: string;
  /** true when the segment reads another command's output through a single `|` */
  piped: boolean;
  /** Offset of `text` in the parsed string */
  start: number;
};

/** Same splitting as splitShell, but remembers which segments follow a pipe. */
export function splitShellSegments(cmd: string): ShellSegment[] {
  const parts: ShellSegment[] = [];
  let piped = false;
  let segStart = 0;
  let quote: '"' | "'" | null = null;

  const push = (end: number) => {
    const raw = cmd.slice(segStart, end);
    const text = raw.trim();
    if (text) parts.push({ text, piped, start: segStart + raw.length - raw.trimStart().length });
  };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n') {
      // `2>&1`, `>&2`: redirection, not a separator
      if (c === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>')) continue;
      push(i);
      const doubled = (c === '|' || c === '&') && cmd[i + 1] === c;
      if (doubled) i++;
      piped = c === '|' && !doubled;
      segStart = i + 1;
    }
  }
  push(cmd.length);
  return parts;
}

type Token = { name: string; start: number; end: number };

/**
 * Command name of one segment and where it sits: skips `FOO=bar`, `sudo`,
 * `timeout 30`, a leading `(`. For `/usr/bin/python3` the name (and range)
 * is just `python3`. `offset` is the segment's start in the parsed string.
 */
function commandToken(segment: string, offset: number): Token | null {
  const words: { w: string; at: number }[] = [];
  for (const m of segment.matchAll(/\S+/g)) {
    const lead = /^[({]*/.exec(m[0])![0].length;
    const w = m[0].slice(lead);
    if (w) words.push({ w, at: (m.index ?? 0) + lead });
  }
  let i = 0;
  // A segment such as `do sed ...` starts with shell syntax before the command.
  while (i < words.length && SHELL_COMMAND_PREFIXES.has(words[i]!.w)) i++;
  if (i < words.length && SHELL_SYNTAX_SEGMENTS.has(words[i]!.w)) return null;
  while (i < words.length) {
    const w = words[i]!.w;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    if (w === 'sudo' || w === 'env' || w === 'nohup' || w === 'time' || w === 'command') {
      i++;
      continue;
    }
    if (w === 'timeout') {
      i++;
      while (i < words.length && words[i]!.w.startsWith('-')) i++;
      if (i < words.length && /^\d/.test(words[i]!.w)) i++;
      continue;
    }
    break;
  }
  const t = words[i];
  if (!t) return null;
  // /usr/bin/python3 -> python3, ./node_modules/.bin/vite -> vite
  const cut = t.w.lastIndexOf('/') + 1;
  const name = t.w.slice(cut);
  const start = offset + t.at + cut;
  return { name, start, end: start + name.length };
}

/** Command name of one segment (see commandToken). */
export function commandName(segment: string): string {
  return commandToken(segment, 0)?.name ?? '';
}

export function categoryOf(name: string): OpCategory {
  return COMMAND_CATEGORY[name] ?? 'other';
}

/**
 * Drop heredoc bodies (`<<'EOF' ... EOF`) so their content is not parsed as
 * commands. The rest of the header line is kept. A body without its closing
 * delimiter (truncated args) is dropped to the end of the string.
 */
const HEREDOC = /<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
export function stripHeredocs(cmd: string): string {
  return cmd.replace(HEREDOC, '<<$2$3');
}

/**
 * Like stripHeredocs, but keeps every offset: heredoc bodies become spaces,
 * so positions found in the result are valid in the original string.
 */
export function maskHeredocs(cmd: string): string {
  return cmd.replace(HEREDOC, (m) => {
    const nl = m.indexOf('\n');
    // no `u` flag: one space per UTF-16 unit, so the length stays the same
    return nl === -1 ? m : m.slice(0, nl) + m.slice(nl).replace(/[\s\S]/g, ' ');
  });
}

/** A plausible command name; filters `)`, `}` and other parsing leftovers. */
const VALID_NAME = /^[A-Za-z_.][\w.+-]*$/;

function stripQuoted(s: string): string {
  return s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
}

/** Does this segment write a file? `>`/`>>` redirection, `sed -i`, `tee`. */
function writesFile(segment: string, name: string): boolean {
  const bare = stripQuoted(segment);
  if (name === 'tee') return true;
  if (name === 'sed' && /\s(-i|--in-place)/.test(bare)) return true;
  // `> f`, `>> f`, but not `2>&1` or `>&2`
  return /(^|[^\d&>])>>?[ \t]*[^\s&>]/.test(bare);
}

export function classifyTerminal(command: string): Op {
  // Mask (not strip) heredocs so offsets stay valid in the original command.
  const segs = splitShellSegments(maskHeredocs(command)).flatMap(({ text, piped, start }) => {
    const tok = commandToken(text, start);
    return tok && VALID_NAME.test(tok.name) ? [{ seg: text, piped, ...tok }] : [];
  });
  const all = [...new Set(segs.map((s) => s.name))];
  if (!segs.length) return { op: '—', category: 'other', all, ops: [], ranges: [] };

  // Steps that do the work: skip helpers (cd, echo …) and pipe filters (`| tail`).
  const isMain = (s: (typeof segs)[number]) => !s.piped && !AUXILIARY.has(s.name);
  const main = segs.filter(isMain);
  const primary = main[0] ?? segs.find((s) => !AUXILIARY.has(s.name)) ?? segs[0]!;
  let category = categoryOf(primary.name);
  if ((category === 'read' || category === 'text') && writesFile(primary.seg, primary.name)) {
    category = 'write';
  }
  // Labels and highlights come from the same ranges, so they cannot drift apart.
  const ranges = segs.map((s): OpRange => ({
    start: s.start,
    end: s.end,
    name: s.name,
    role: s === primary || isMain(s) ? 'main' : AUXILIARY.has(s.name) ? 'aux' : 'pipe',
  }));
  const ops = [...new Set(ranges.filter((r) => r.role === 'main').map((r) => r.name))];
  return { op: primary.name, category, all, ops, ranges };
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

export function classify(tool: string, args: string): Op {
  if (tool === 'terminal' || tool === 'Bash') return classifyTerminal(args);

  if (tool === 'file_editor') {
    // args is `<command> <path>`, built by toSpans: the command is the first word.
    const sub = /^\S*/.exec(args)![0];
    const list = sub ? [sub] : [];
    const ranges: OpRange[] = sub ? [{ start: 0, end: sub.length, name: sub, role: 'main' }] : [];
    return { op: sub || '—', category: FILE_EDITOR_CATEGORY[sub] ?? 'other', all: list, ops: list, ranges };
  }

  // Claude Code file tools: the tool name is the operation; args is only the path / pattern.
  const claudeOps: Record<string, OpCategory> = {
    Write: 'create',
    Edit: 'edit',
    Read: 'view',
    Glob: 'list',
    Grep: 'search',
  };
  const claudeCat = claudeOps[tool];
  if (claudeCat) return { op: tool, category: claudeCat, all: [tool], ops: [tool], ranges: [] };

  // browser_* and others: the operation is in the tool name, not in args.
  if (tool.startsWith('browser_')) {
    const action = tool.slice('browser_'.length);
    return { op: action, category: 'browser', all: [action], ops: [action], ranges: [] };
  }

  return { op: tool, category: 'other', all: [tool], ops: [tool], ranges: [] };
}

/**
 * Cross-framework mapping for statistics only; the UI keeps each framework's
 * own tool names.
 */
export function canonicalTool(
  tool: string,
): 'shell' | 'file' | 'search' | 'browser' | 'end' | 'note' | 'other' {
  if (tool === 'terminal' || tool === 'Bash') return 'shell';
  if (tool === 'file_editor' || tool === 'Write' || tool === 'Edit' || tool === 'Read') return 'file';
  if (tool === 'Glob' || tool === 'Grep') return 'search';
  if (tool.startsWith('browser_')) return 'browser';
  if (tool === 'finish') return 'end';
  if (tool === 'text' || tool === 'agent_message') return 'note';
  if (tool === 'cli_error' || tool === 'conversation_error') return 'note';
  return 'other';
}
