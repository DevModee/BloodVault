// The part of Obsidian a plugin sees, rebuilt over plain text messages. A plugin gets the
// open note and its own data.json, and hands back the note. Nothing else is reachable.
"use strict";
(function () {
  const add = (name, value) => Object.defineProperty(Array.prototype, name, { value, configurable: true, writable: true });
  add("first", function () { return this[0]; });
  add("last", function () { return this[this.length - 1]; });
  add("contains", function (x) { return this.includes(x); });
  add("remove", function (x) { const i = this.indexOf(x); if (i >= 0) this.splice(i, 1); });
  add("unique", function () { return [...new Set(this)]; });
  add("shuffle", function () {
    for (let i = this.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this[i], this[j]] = [this[j], this[i]];
    }
    return this;
  });

  // The engine has no Intl. Case is ignored and runs of digits compare as numbers.
  const compare = (a, b) => {
    const parts = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").match(/\d+|\D+/g) || [];
    const x = parts(a), y = parts(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (/^\d/.test(x[i]) && /^\d/.test(y[i])) { if (+x[i] !== +y[i]) return +x[i] - +y[i]; continue; }
      return x[i] < y[i] ? -1 : 1;
    }
    return x.length - y.length;
  };
  globalThis.Intl = { Collator: class { compare(a, b) { return compare(a, b); } } };
  globalThis.navigator = { language: "en" };
  globalThis.console = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

  let text = "", from = 0, to = 0, path = "Note.md", data = null;
  const notices = [];
  const commands = new Map();
  let made = null, reply = null;

  const clamp = (n) => Math.max(0, Math.min(text.length, n));
  const toPos = (offset) => {
    const before = text.slice(0, offset).split("\n");
    return { line: before.length - 1, ch: before[before.length - 1].length };
  };
  const toOffset = (p) => {
    const lines = text.split("\n");
    const line = Math.max(0, Math.min(lines.length - 1, p.line));
    let n = 0;
    for (let i = 0; i < line; i++) n += lines[i].length + 1;
    return n + Math.max(0, Math.min(lines[line].length, p.ch));
  };

  const editor = {
    getValue: () => text,
    setValue: (v) => { text = String(v); from = clamp(from); to = clamp(to); },
    getCursor: (which) => toPos(which === "from" || which === "anchor" ? from : to),
    setCursor: (p, ch) => { from = to = toOffset(typeof p === "number" ? { line: p, ch: ch || 0 } : p); },
    setSelection: (a, b = a) => { const x = toOffset(a), y = toOffset(b); from = Math.min(x, y); to = Math.max(x, y); },
    getLine: (n) => text.split("\n")[n] ?? "",
    setLine: (n, v) => editor.replaceRange(String(v), { line: n, ch: 0 }, { line: n, ch: editor.getLine(n).length }),
    lineCount: () => text.split("\n").length,
    lastLine: () => text.split("\n").length - 1,
    posToOffset: toOffset,
    offsetToPos: toPos,
    getRange: (a, b) => text.slice(toOffset(a), toOffset(b)),
    getSelection: () => text.slice(from, to),
    somethingSelected: () => to > from,
    listSelections: () => [{ anchor: toPos(from), head: toPos(to) }],
    replaceSelection: (v) => { text = text.slice(0, from) + v + text.slice(to); from = to = from + String(v).length; },
    replaceRange: (v, a, b = a) => {
      const x = toOffset(a), y = Math.max(x, toOffset(b));
      text = text.slice(0, x) + v + text.slice(y);
      const moved = (at) => (at <= x ? at : at >= y ? at + String(v).length - (y - x) : x + String(v).length);
      from = moved(from);
      to = moved(to);
    },
    focus() {},
  };

  // Headings, links, list items and blocks of the open note, in the shape the metadata cache
  // gives them. Plugins read these positions to decide which lines they may rewrite.
  const cache = () => {
    const rows = text.split("\n");
    const out = { headings: [], links: [], embeds: [], listItems: [], sections: [] };
    const at = (first, col, last, endCol) => ({ start: { line: first, col }, end: { line: last, col: endCol } });
    const block = (type, first, last) => out.sections.push({ type, position: at(first, 0, last, rows[last].length) });
    const fence = /^\s*(```|~~~)/;
    const heading = /^(#{1,6})\s+(.*)$/;
    const item = /^(\s*)(?:[-*+]|\d+[.)])(?:\s|$)/;
    const plain = (row) => row.trim() !== "" && !fence.test(row) && !heading.test(row);
    const links = (row, line) => {
      for (const m of row.matchAll(/(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g)) {
        const link = { link: m[2], displayText: m[3] || m[2], position: at(line, m.index, line, m.index + m[0].length) };
        (m[1] ? out.embeds : out.links).push(link);
      }
    };

    let line = 0;
    if (rows[0].trimEnd() === "---") {
      const close = rows.findIndex((row, i) => i > 0 && row.trimEnd() === "---");
      if (close > 0) {
        out.frontmatterPosition = at(0, 0, close, rows[close].length);
        block("yaml", 0, close);
        line = close + 1;
      }
    }
    while (line < rows.length) {
      const row = rows[line];
      if (row.trim() === "") { line++; continue; }
      const opens = fence.exec(row);
      const head = heading.exec(row);
      let end = line;
      if (opens) {
        end++;
        while (end < rows.length && !rows[end].trimStart().startsWith(opens[1])) end++;
        end = Math.min(end, rows.length - 1);
        block("code", line, end);
        end++;
      } else if (head) {
        out.headings.push({ heading: head[2], level: head[1].length, position: at(line, 0, line, row.length) });
        links(row, line);
        block("heading", line, line);
        end++;
      } else if (item.test(row)) {
        // A root item points at minus the line the list starts on, the others at their parent.
        const above = [];
        for (; end < rows.length && plain(rows[end]); end++) {
          const m = item.exec(rows[end]);
          if (m) {
            const indent = m[1].length;
            while (above.length && above[above.length - 1].indent >= indent) above.pop();
            const parent = above.length ? above[above.length - 1].line : -(line || 1);
            out.listItems.push({ parent, position: at(end, indent, end, rows[end].length) });
            above.push({ indent, line: end });
          }
          links(rows[end], end);
        }
        block("list", line, end - 1);
      } else {
        for (; end < rows.length && plain(rows[end]) && !item.test(rows[end]); end++) links(rows[end], end);
        block(row.startsWith(">") ? "blockquote" : row.startsWith("|") ? "table" : "paragraph", line, end - 1);
      }
      line = end;
    }
    return out;
  };

  const file = () => ({ path, name: path.replace(/^.*\//, ""), basename: path.replace(/^.*\//, "").replace(/\.(md|markdown)$/i, ""), extension: path.split(".").pop() });
  class MarkdownView {}
  const view = () => Object.assign(new MarkdownView(), { editor, file: file() });
  class Plugin {
    constructor(app, manifest) { this.app = app; this.manifest = manifest; }
    addCommand(c) { commands.set(c.id, c); return c; }
    addRibbonIcon() { return {}; }
    addStatusBarItem() { return { setText() {} }; }
    addSettingTab() {}
    registerEvent() {}
    registerDomEvent() {}
    registerInterval() {}
    registerMarkdownCodeBlockProcessor() {}
    registerMarkdownPostProcessor() {}
    register() {}
    async loadData() { return data; }
    async saveData() {}
  }
  const app = {
    workspace: {
      getActiveViewOfType: view,
      getActiveFile: file,
      get activeEditor() { return { editor, file: file() }; },
      on: () => ({}),
      onLayoutReady: (f) => f(),
    },
    metadataCache: { getFileCache: cache, on: () => ({}) },
    vault: { on: () => ({}) },
  };
  const obsidian = {
    Plugin,
    MarkdownView,
    PluginSettingTab: class {},
    Modal: class {},
    SuggestModal: class {},
    FuzzySuggestModal: class {},
    EditorSuggest: class {},
    Setting: class {},
    Notice: class { constructor(message) { notices.push(String(message)); } },
    normalizePath: (p) => String(p).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
    Platform: { isDesktop: true, isMobile: false, isDesktopApp: true },
  };
  globalThis.require = (name) => {
    if (name === "obsidian") return obsidian;
    throw new Error("BloodVault has no '" + name + "' for plugins");
  };

  // Runs the plugin's main.js, which puts its class in module.exports.
  globalThis.bvRun = (body) => {
    const module = { exports: {} };
    body(module, module.exports, globalThis.require);
    const Made = module.exports.default || module.exports;
    made = new Made(app, {});
  };

  const canRun = (c) => {
    if (c.editorCheckCallback) return c.editorCheckCallback(true, editor, view());
    if (c.checkCallback) return c.checkCallback(true);
    return true;
  };

  globalThis.bvSend = (message) => {
    const m = JSON.parse(message);
    reply = null;
    if (m.op === "facts" || m.op === "script") { bvDataview(m, (r) => { reply = r; }); return; }
    if (m.op === "load") {
      try { data = m.data ? JSON.parse(m.data) : null; } catch { data = null; }
      Promise.resolve(made.onload()).then(() => {
        reply = { commands: [...commands.values()].map((c) => ({ id: String(c.id), name: String(c.name) })) };
      });
      return;
    }
    text = m.head + m.sel + m.tail;
    from = m.head.length;
    to = from + m.sel.length;
    path = m.path;
    const c = commands.get(m.id);
    if (!c) throw new Error("the plugin has no command " + m.id);
    let ran;
    if (canRun(c) === false) notices.push("This command does not apply here");
    else if (c.editorCallback) ran = c.editorCallback(editor, view());
    else if (c.editorCheckCallback) ran = c.editorCheckCallback(false, editor, view());
    else if (c.checkCallback) ran = c.checkCallback(false);
    else if (c.callback) ran = c.callback();
    Promise.resolve(ran).then(() => {
      reply = { head: text.slice(0, from), sel: text.slice(from, to), tail: text.slice(to), notices };
    });
  };
  globalThis.bvTake = () => (reply ? JSON.stringify(reply) : "");
})();

// Dataview for scripts in notes. A script reads what the vault knows about its notes and
// writes Markdown. It cannot change a note, and there is no page, file or network to reach.
(function () {
  let facts = [], byPath = new Map(), made = new Map(), back = null, here = "", out = [], boxes = [];

  const pad = (n, size = 2) => String(n).padStart(size, "0");
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const MS = { millisecond: 1, second: 1000, minute: 60000, hour: 3600000, day: 86400000, week: 604800000 };
  const unit = (u) => {
    const name = String(u).toLowerCase().replace(/s$/, "");
    if (name === "month" || name === "year" || MS[name]) return name;
    throw new Error("BloodVault does not know the time unit " + u);
  };

  class Duration {
    constructor(parts) { this.parts = {}; for (const k of Object.keys(parts)) this.parts[unit(k)] = Number(parts[k]); }
    static fromObject(parts) { return new Duration(parts); }
    static fromMillis(ms) { return new Duration({ milliseconds: ms }); }
    valueOf() {
      let ms = 0;
      for (const [k, v] of Object.entries(this.parts)) ms += v * (k === "month" ? 30 * MS.day : k === "year" ? 365 * MS.day : MS[k]);
      return ms;
    }
    toMillis() { return this.valueOf(); }
    as(u) { const k = unit(u); return this.parts[k] !== undefined && Object.keys(this.parts).length === 1 ? this.parts[k] : this.valueOf() / (k === "month" ? 30 * MS.day : k === "year" ? 365 * MS.day : MS[k]); }
    get days() { return this.as("day"); }
    get hours() { return this.as("hour"); }
    get minutes() { return this.as("minute"); }
    get seconds() { return this.as("second"); }
    get weeks() { return this.as("week"); }
    get months() { return this.as("month"); }
    get years() { return this.as("year"); }
    toString() { return Object.entries(this.parts).map(([k, v]) => `${v} ${k}${v === 1 ? "" : "s"}`).join(", "); }
  }

  class DateTime {
    constructor(date, plain = false) { this.date = date; this.plain = plain; }
    static now() { return new DateTime(new Date()); }
    static local(y, m = 1, d = 1, h = 0, min = 0, s = 0) { return y === undefined ? DateTime.now() : new DateTime(new Date(y, m - 1, d, h, min, s)); }
    static fromMillis(ms) { return new DateTime(new Date(ms)); }
    static fromJSDate(d) { return new DateTime(new Date(d.getTime())); }
    static fromISO(text) {
      const m = /^(\d{4})-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?$/.exec(String(text).trim());
      if (!m) return new DateTime(new Date(NaN));
      if (m[7]) return new DateTime(new Date(String(text).trim().replace(" ", "T")));
      const d = new Date(+m[1], +m[2] - 1, +(m[3] || 1), +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
      return new DateTime(d.getMonth() === +m[2] - 1 ? d : new Date(NaN), !m[4]);
    }
    get isValid() { return !isNaN(this.date.getTime()); }
    get year() { return this.date.getFullYear(); }
    get month() { return this.date.getMonth() + 1; }
    get day() { return this.date.getDate(); }
    get hour() { return this.date.getHours(); }
    get minute() { return this.date.getMinutes(); }
    get second() { return this.date.getSeconds(); }
    get weekday() { return this.date.getDay() || 7; }
    get weekYear() { return new Date(this.year, this.month - 1, this.day + 4 - this.weekday).getFullYear(); }
    get weekNumber() {
      const thursday = new Date(this.year, this.month - 1, this.day + 4 - this.weekday);
      return 1 + Math.round((thursday - new Date(thursday.getFullYear(), 0, 4)) / MS.week - ((4 - (new Date(thursday.getFullYear(), 0, 4).getDay() || 7)) / 7));
    }
    get monthLong() { return MONTHS[this.month - 1]; }
    get monthShort() { return MONTHS[this.month - 1].slice(0, 3); }
    get weekdayLong() { return DAYS[this.weekday - 1]; }
    get weekdayShort() { return DAYS[this.weekday - 1].slice(0, 3); }
    valueOf() { return this.date.getTime(); }
    toMillis() { return this.date.getTime(); }
    toJSDate() { return new Date(this.date.getTime()); }
    plus(by, sign = 1) {
      const parts = (by instanceof Duration ? by : new Duration(typeof by === "number" ? { milliseconds: by } : by)).parts;
      const d = new Date(this.date.getTime());
      const months = sign * ((parts.month || 0) + 12 * (parts.year || 0));
      if (months) {
        const day = d.getDate();
        d.setDate(1);
        d.setMonth(d.getMonth() + months);
        d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
      }
      const days = sign * ((parts.day || 0) + 7 * (parts.week || 0));
      if (days) d.setDate(d.getDate() + days);
      let ms = 0;
      for (const k of ["hour", "minute", "second", "millisecond"]) ms += (parts[k] || 0) * MS[k];
      return new DateTime(ms ? new Date(d.getTime() + sign * ms) : d, this.plain && !ms);
    }
    minus(by) { return this.plus(by, -1); }
    startOf(u) {
      const k = unit(u), t = this;
      if (k === "year") return DateTime.local(t.year);
      if (k === "month") return DateTime.local(t.year, t.month);
      if (k === "week") return DateTime.local(t.year, t.month, t.day - t.weekday + 1);
      if (k === "day") return DateTime.local(t.year, t.month, t.day);
      return DateTime.local(t.year, t.month, t.day, t.hour, k === "hour" ? 0 : t.minute, k === "second" ? t.second : 0);
    }
    endOf(u) { return new DateTime(new Date(this.startOf(u).plus({ [unit(u)]: 1 }).toMillis() - 1)); }
    hasSame(other, u) { return this.startOf(u).toMillis() === other.startOf(u).toMillis(); }
    diff(other, u = "milliseconds") {
      const k = unit(Array.isArray(u) ? u[0] : u);
      if (k === "month" || k === "year") {
        const months = (this.year - other.year) * 12 + this.month - other.month - (this.day < other.day ? 1 : 0);
        return new Duration({ [k]: k === "month" ? months : months / 12 });
      }
      let ms = this - other;
      if (k === "day" || k === "week") ms -= (this.date.getTimezoneOffset() - other.date.getTimezoneOffset()) * MS.minute;
      return new Duration({ [k]: ms / MS[k] });
    }
    diffNow(u) { return this.diff(DateTime.now(), u); }
    toISODate() { return `${pad(this.year, 4)}-${pad(this.month)}-${pad(this.day)}`; }
    toISOTime() { return `${pad(this.hour)}:${pad(this.minute)}:${pad(this.second)}`; }
    toISO() { return `${this.toISODate()}T${this.toISOTime()}`; }
    toFormat(form) {
      const t = this, h = t.hour % 12 || 12;
      const parts = { yyyy: pad(t.year, 4), yy: pad(t.year % 100), y: t.year, MMMM: t.monthLong, MMM: t.monthShort, MM: pad(t.month), M: t.month, dd: pad(t.day), d: t.day, HH: pad(t.hour), H: t.hour, hh: pad(h), h, mm: pad(t.minute), m: t.minute, ss: pad(t.second), s: t.second, a: t.hour < 12 ? "AM" : "PM", EEEE: t.weekdayLong, cccc: t.weekdayLong, EEE: t.weekdayShort, ccc: t.weekdayShort, c: t.weekday, E: t.weekday, WW: pad(t.weekNumber), W: t.weekNumber, kkkk: t.weekYear, LLLL: t.monthLong, LLL: t.monthShort, LL: pad(t.month), L: t.month };
      return String(form).replace(/'([^']*)'|([A-Za-z])\2*/g, (all, quoted) => {
        if (quoted !== undefined) return quoted;
        if (parts[all] === undefined) throw new Error("BloodVault does not know the date format " + all);
        return parts[all];
      });
    }
    toLocaleString() { return this.toString(); }
    toRelative() {
      const days = Math.round(this.startOf("day").diff(DateTime.now().startOf("day"), "days").days);
      return days === 0 ? "today" : days > 0 ? `in ${days} day${days === 1 ? "" : "s"}` : `${-days} day${days === -1 ? "" : "s"} ago`;
    }
    toString() { return this.isValid ? (this.plain || this.toISOTime() === "00:00:00" ? this.toISODate() : `${this.toISODate()} ${pad(this.hour)}:${pad(this.minute)}`) : "Invalid date"; }
  }

  const stem = (path) => path.replace(/^.*\//, "").replace(/\.md$/i, "");
  class Link {
    constructor(path, display, embed = false, sub = "") { this.path = path; this.display = display; this.embed = embed; this.subpath = sub; this.type = sub ? "header" : "file"; }
    withDisplay(display) { return new Link(this.path, display, this.embed, this.subpath); }
    withPath(path) { return new Link(path, this.display, this.embed, this.subpath); }
    withEmbed(embed) { return new Link(this.path, this.display, embed, this.subpath); }
    fileName() { return stem(this.path); }
    markdown() { return this.toString(); }
    equals(other) { return other instanceof Link && other.path === this.path && other.subpath === this.subpath; }
    toString() {
      const name = String(this.display || stem(this.path) + (this.subpath ? " > " + this.subpath : "")).replace(/[|\[\]\n]/g, " ");
      return `${this.embed ? "!" : ""}[[${this.path.replace(/\.md$/i, "")}${this.subpath ? "#" + this.subpath : ""}|${name}]]`;
    }
  }

  const fold = (s) => String(s).toLowerCase();
  // The same rule wikilinks follow: a full path first, then a name found once or closest.
  const find = (name) => {
    const want = fold(name).replace(/\.md$/, "").replace(/^\//, "");
    if (byPath.has(want + ".md")) return byPath.get(want + ".md");
    const from = here.includes("/") ? here.slice(0, here.lastIndexOf("/") + 1) : "";
    if (byPath.has(fold(from) + want + ".md")) return byPath.get(fold(from) + want + ".md");
    return facts.find((f) => fold(f.path).endsWith("/" + want + ".md"));
  };

  const linkOf = (inner, embed = false) => {
    const [target, display] = inner.split("|");
    const [name, sub] = target.split("#");
    const note = name ? find(name) : byPath.get(fold(here));
    return new Link(note ? note.path : name, display, embed, sub || "");
  };
  // Text of a property as a value: a date, a link or, for inline fields, a number or a list.
  const value = (v, inline = false) => {
    if (Array.isArray(v)) return v.map((x) => value(x));
    if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = value(v[k]); return o; }
    if (typeof v !== "string") return v;
    const s = v.trim();
    if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) { const d = DateTime.fromISO(s); return d.isValid ? d : v; }
    const one = /^(!?)\[\[([^\[\]]+)\]\]$/.exec(s);
    if (one) return linkOf(one[2], one[1] === "!");
    if (!inline) return v;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (/^(true|false)$/i.test(s)) return fold(s) === "true";
    if (/^\[\[[^\[\]]+\]\](\s*,\s*\[\[[^\[\]]+\]\])+$/.test(s)) return s.split(/\s*,\s*(?=\[\[)/).map((x) => value(x));
    return s;
  };

  const keyOf = (k) => fold(k).replace(/\s+/g, "-");

  const links = () => {
    if (back) return back;
    back = new Map();
    for (const f of facts) for (const to of f.links) {
      if (!back.has(to)) back.set(to, new Set());
      back.get(to).add(f.path);
    }
    return back;
  };
  // Work done the first time a property is read, since most scripts read few of them.
  const lazy = (proto, parts) => {
    for (const [key, make] of Object.entries(parts)) {
      Object.defineProperty(proto, key, { enumerable: true, configurable: true, get() {
        const v = make(this);
        Object.defineProperty(this, key, { value: v, enumerable: true, writable: true, configurable: true });
        return v;
      } });
    }
  };
  class Task {
    constructor(f, t) {
      this.task = true; this.checked = this.completed = this.fullyCompleted = t.done; this.status = t.done ? "x" : " ";
      this.text = this.visual = t.text; this.line = t.line; this.lineCount = 1; this.path = f.path; this.children = [];
      if (t.fields.length) Object.assign(this, fieldsOf(t.fields));
    }
  }
  lazy(Task.prototype, {
    link: (t) => new Link(t.path),
    section: (t) => new Link(t.path),
    tags: (t) => t.text.match(/#[\p{L}\p{N}_\/-]+/gu) || [],
  });
  const FACTS = Symbol("facts"), PAGE = Symbol("page");
  class File { constructor(f, p) { this[FACTS] = f; this[PAGE] = p; this.path = f.path; this.ext = "md"; this.size = f.size; this.starred = false; this.frontmatter = f.front || {}; } }
  lazy(File.prototype, {
    name: (x) => stem(x.path),
    folder: (x) => (x.path.includes("/") ? x.path.slice(0, x.path.lastIndexOf("/")) : ""),
    link: (x) => new Link(x.path),
    mtime: (x) => DateTime.fromISO(x[FACTS].mtime),
    ctime: (x) => (x[FACTS].ctime ? DateTime.fromISO(x[FACTS].ctime) : x.mtime),
    mday: (x) => x.mtime.startOf("day"),
    cday: (x) => x.ctime.startOf("day"),
    day: (x) => { const d = /(\d{4}-\d{2}-\d{2})/.exec(x.name), p = x[PAGE]; return d ? DateTime.fromISO(d[1]) : p.date instanceof DateTime ? p.date.startOf("day") : undefined; },
    etags: (x) => array(x[FACTS].tags.map((t) => "#" + t)),
    tags: (x) => {
      const tags = new Set();
      for (const t of x[FACTS].tags) { const parts = t.split("/"); for (let i = 1; i <= parts.length; i++) tags.add("#" + parts.slice(0, i).join("/")); }
      return array([...tags]);
    },
    aliases: (x) => array(x[FACTS].aliases),
    outlinks: (x) => array(x[FACTS].links.map((to) => new Link(to))),
    inlinks: (x) => array([...(links().get(x.path) || [])].map((from) => new Link(from))),
    tasks: (x) => array(x[FACTS].tasks.map((t) => new Task(x[FACTS], t))),
    lists: (x) => x.tasks,
  });
  const fieldsOf = (list) => {
    const o = {};
    for (const [key, raw] of list) {
      const v = value(raw, true);
      const low = keyOf(key);
      o[key] = o[key] === undefined ? v : [].concat(o[key], v);
      if (low !== key) o[low] = o[low] === undefined ? v : [].concat(o[low], v);
    }
    return o;
  };
  const page = (f) => {
    if (made.has(f.path)) return made.get(f.path);
    const p = {};
    made.set(f.path, p);
    const front = f.front || {};
    for (const k of Object.keys(front)) { const v = value(front[k]); p[k] = v; const low = keyOf(k); if (low !== k && !(low in p)) p[low] = v; }
    if (f.fields.length) {
      const inline = fieldsOf(f.fields);
      for (const k of Object.keys(inline)) if (!(k in p)) p[k] = inline[k];
    }
    p.file = new File(f, p);
    return p;
  };

  const rank = (v) => v === null || v === undefined ? 0 : typeof v === "boolean" ? 1 : typeof v === "number" ? 2 : typeof v === "string" ? 3 : v instanceof DateTime ? 4 : v instanceof Duration ? 5 : v instanceof Link ? 6 : 7;
  const compare = (a, b) => {
    const x = rank(a), y = rank(b);
    if (x !== y) return x - y;
    if (x === 0) return 0;
    if (x === 6) return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    if (x === 7) {
      const p = Array.isArray(a) || a instanceof Set || isArray(a) ? [...a] : [JSON.stringify(a)], q = Array.isArray(b) || b instanceof Set || isArray(b) ? [...b] : [JSON.stringify(b)];
      for (let i = 0; i < Math.min(p.length, q.length); i++) { const c = compare(p[i], q[i]); if (c) return c; }
      return p.length - q.length;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };

  const DATA = Symbol("rows");
  const isArray = (v) => Boolean(v && typeof v === "object" && v[DATA]);
  const plain = (v) => (isArray(v) ? v[DATA] : Array.isArray(v) ? v : v === undefined || v === null ? [] : typeof v !== "string" && v[Symbol.iterator] ? [...v] : [v]);
  const methods = {
    where(f) { return array(this[DATA].filter(f)); },
    filter(f) { return array(this[DATA].filter(f)); },
    map(f) { return array(this[DATA].map(f)); },
    flatMap(f) { return array(this[DATA].flatMap((v, i, all) => plain(f(v, i, all)))); },
    mutate(f) { this[DATA].forEach(f); return this; },
    limit(n) { return array(this[DATA].slice(0, n)); },
    slice(a, b) { return array(this[DATA].slice(a, b)); },
    concat(other) { return array(this[DATA].concat(plain(other))); },
    indexOf(x, from) { return this[DATA].findIndex((v, i) => i >= (from || 0) && compare(v, x) === 0); },
    find(f) { return this[DATA].find(f); },
    findIndex(f) { return this[DATA].findIndex(f); },
    includes(x) { return this[DATA].some((v) => compare(v, x) === 0); },
    contains(x) { return this[DATA].some((v) => compare(v, x) === 0); },
    join(sep = ", ") { return this[DATA].map((v) => show(v)).join(sep); },
    sort(key = (x) => x, dir = "asc", by = compare) { const sign = dir === "desc" ? -1 : 1; return array([...this[DATA]].sort((a, b) => sign * by(key(a), key(b)))); },
    sortInPlace(key = (x) => x, dir = "asc", by = compare) { const sign = dir === "desc" ? -1 : 1; this[DATA].sort((a, b) => sign * by(key(a), key(b))); return this; },
    groupBy(key, by = compare) {
      const sorted = [...this[DATA]].map((v) => [key(v), v]).sort((a, b) => by(a[0], b[0]));
      const groups = [];
      for (const [k, v] of sorted) {
        if (!groups.length || by(groups[groups.length - 1].key, k) !== 0) groups.push({ key: k, rows: [] });
        groups[groups.length - 1].rows.push(v);
      }
      for (const g of groups) g.rows = array(g.rows);
      return array(groups);
    },
    distinct(key = (x) => x, by = compare) { const kept = []; for (const v of this[DATA]) { const k = key(v); if (!kept.some((o) => by(o[0], k) === 0)) kept.push([k, v]); } return array(kept.map((o) => o[1])); },
    every(f) { return this[DATA].every(f); },
    some(f) { return this[DATA].some(f); },
    none(f) { return !this[DATA].some(f); },
    first() { return this[DATA][0]; },
    last() { return this[DATA][this[DATA].length - 1]; },
    to(key) { return array(this[DATA].flatMap((v) => (v === null || v === undefined || v[key] === undefined || v[key] === null ? [] : isArray(v[key]) || Array.isArray(v[key]) ? plain(v[key]) : [v[key]]))); },
    into(key) { return array(this[DATA].map((v) => (v === null || v === undefined ? undefined : v[key]))); },
    forEach(f) { this[DATA].forEach(f); },
    sum() { return this[DATA].reduce((a, v) => a + Number(v || 0), 0); },
    avg() { return this[DATA].length ? this.sum() / this[DATA].length : 0; },
    min() { return this[DATA].reduce((a, v) => (a === undefined || compare(v, a) < 0 ? v : a), undefined); },
    max() { return this[DATA].reduce((a, v) => (a === undefined || compare(v, a) > 0 ? v : a), undefined); },
    reduce(...args) { return this[DATA].reduce(...args); },
    array() { return [...this[DATA]]; },
    toString() { return this.join(); },
    toJSON() { return this[DATA]; },
  };
  const array = (rows) => {
    if (isArray(rows)) return rows;
    const target = [...plain(rows)];
    return new Proxy(target, {
      get(t, key, self) {
        if (key === DATA) return t;
        if (key === "values") return t;
        if (key === "length" || typeof key === "symbol" || /^\d+$/.test(key)) return t[key];
        if (Object.prototype.hasOwnProperty.call(methods, key)) return methods[key].bind(self);
        return methods.to.call(self, key);
      },
    });
  };

  // Sources: "folder", #tag, [[note]], outgoing([[note]]), with and, or, ! or - and parentheses.
  const source = (text) => {
    const words = String(text).match(/"[^"]*"|\[\[[^\]]*\]\]|#[\p{L}\p{N}_\/-]+|[()!-]|&|\||[A-Za-z]+/gu) || [];
    if (words.join("") !== String(text).replace(/"[^"]*"|\[\[[^\]]*\]\]|\s+/g, (m) => (/^\s/.test(m) ? "" : m))) throw new Error("BloodVault does not read the source " + text);
    let i = 0;
    const word = () => fold(words[i] || "");
    const atom = () => {
      const w = words[i++];
      if (w === undefined) throw new Error("the source " + text + " is not complete");
      if (w === "(") { const e = either(); if (words[i++] !== ")") throw new Error("the source " + text + " has an open parenthesis"); return e; }
      if (w === "!" || w === "-" || fold(w) === "not") { const e = atom(); return (f) => !e(f); }
      if (w[0] === '"') {
        const at = fold(w.slice(1, -1)).replace(/^\/|\/$/g, "");
        return (f) => at === "" || fold(f.path).startsWith(at + "/") || fold(f.path) === at || fold(f.path) === at + ".md";
      }
      if (w[0] === "#") { const tag = fold(w.slice(1)); return (f) => f.tags.some((t) => fold(t) === tag || fold(t).startsWith(tag + "/")); }
      if (w[0] === "[") { const to = linkOf(w.slice(2, -2)).path; return (f) => f.links.includes(to); }
      if (fold(w) === "outgoing" && words[i] === "(" && (words[i + 1] || "")[0] === "[" && words[i + 2] === ")") {
        const from = byPath.get(fold(linkOf(words[i + 1].slice(2, -2)).path));
        i += 3;
        return (f) => Boolean(from) && from.links.includes(f.path);
      }
      throw new Error("BloodVault does not read " + w + " in the source " + text);
    };
    const both = () => { let a = atom(); while (word() === "and" || word() === "&") { i++; const x = a, y = atom(); a = (f) => x(f) && y(f); } return a; };
    const either = () => { let a = both(); while (word() === "or" || word() === "|") { i++; const x = a, y = both(); a = (f) => x(f) || y(f); } return a; };
    const test = either();
    if (i < words.length) throw new Error("BloodVault does not read " + words[i] + " in the source " + text);
    return test;
  };
  const chosen = (text) => (text === undefined || text === null || String(text).trim() === "" ? facts : facts.filter(source(text)));

  const show = (v) => {
    if (v === null || v === undefined) return "-";
    if (typeof v === "number") return String(Number.isInteger(v) ? v : Math.round(v * 100) / 100);
    if (v instanceof DateTime || v instanceof Duration || v instanceof Link || typeof v !== "object") return String(v);
    if (Array.isArray(v) || isArray(v) || v instanceof Set) return [...v].map(show).join(", ");
    if (v.file && v.file.link) return String(v.file.link);
    if (v.task) return v.text;
    return Object.entries(v).map(([k, x]) => `${k}: ${show(x)}`).join(", ");
  };
  const oneLine = (v) => show(v).replace(/\s*\n\s*/g, " ");
  const cell = (v) => oneLine(v).replace(/\\?\|/g, "\\|");
  const lineCount = () => out.reduce((n, block) => n + block.split("\n").length + 1, 0);
  const write = (block) => { out.push(block); };

  const tableText = (heads, rows) => {
    if (rows === undefined) { rows = heads; heads = []; }
    const body = plain(rows).map((r) => plain(r));
    const wide = Math.max(plain(heads).length, 1, ...body.map((r) => r.length));
    const row = (cells) => "| " + Array.from({ length: wide }, (_, i) => (i < cells.length ? cell(cells[i]) : "")).join(" | ") + " |";
    return [row(plain(heads)), "|" + " --- |".repeat(wide), ...body.map(row)].join("\n");
  };
  const listText = (items, depth = 0) => plain(items).map((v) => (Array.isArray(v) || isArray(v) ? listText(v, depth + 1) : "    ".repeat(depth) + "- " + oneLine(v))).join("\n");
  const taskRows = (list) => {
    const rows = [], at = lineCount();
    for (const t of list) { boxes.push({ at: at + rows.length, path: t.path, line: t.line, text: t.text }); rows.push(`- [${t.completed ? "x" : " "}] ${t.text}`); }
    if (rows.length) write(rows.join("\n"));
  };
  const marks = { b: "**", strong: "**", i: "*", em: "*", code: "`", s: "~~", del: "~~", mark: "==" };
  const durations = (text) => {
    const parts = {};
    const short = { s: "second", sec: "second", m: "minute", min: "minute", h: "hour", hr: "hour", d: "day", w: "week", wk: "week", mo: "month", yr: "year", y: "year" };
    const left = String(text).replace(/(-?\d+(?:\.\d+)?)\s*([a-z]+)\s*,?\s*/gi, (_, n, u) => { const k = unit(short[fold(u)] || u); parts[k] = (parts[k] || 0) + Number(n); return ""; });
    return left.trim() || !Object.keys(parts).length ? null : new Duration(parts);
  };

  const dv = {
    pages: (text) => array(chosen(text).map(page)),
    pagePaths: (text) => array(chosen(text).map((f) => f.path)),
    page: (path) => { const f = path instanceof Link ? byPath.get(fold(path.path)) : find(String(path)); return f && page(f); },
    current: () => { const f = byPath.get(fold(here)); return f && page(f); },
    array, isArray: (v) => isArray(v) || Array.isArray(v),
    header: (level, text) => write("#".repeat(Math.max(1, Math.min(6, level | 0))) + " " + oneLine(text)),
    paragraph: (text) => write(show(text)),
    span: (text) => write(show(text)),
    el: (tag, text) => {
      const name = fold(tag), h = /^h([1-6])$/.exec(name);
      write(h ? "#".repeat(+h[1]) + " " + oneLine(text) : marks[name] ? marks[name] + oneLine(text) + marks[name] : name === "li" ? "- " + oneLine(text) : show(text));
    },
    list: (items) => write(listText(items)),
    table: (heads, rows) => write(tableText(heads, rows)),
    taskList: (tasks, grouped = true) => {
      const all = plain(tasks).flatMap((t) => (t.rows ? plain(t.rows) : [t]));
      if (!grouped) return taskRows(all);
      const files = new Map();
      for (const t of all) { if (!files.has(t.path)) files.set(t.path, []); files.get(t.path).push(t); }
      for (const [path, rows] of files) { write("**" + new Link(path) + "** (" + rows.length + ")"); taskRows(rows); }
    },
    markdownTable: tableText,
    markdownList: (items) => listText(items),
    markdownTaskList: (tasks) => plain(tasks).map((t) => `- [${t.completed ? "x" : " "}] ${t.text}`).join("\n"),
    fileLink: (path, embed = false, display) => new Link(String(path), display, embed),
    sectionLink: (path, sub, embed = false, display) => new Link(String(path), display, embed, String(sub)),
    blockLink: (path, sub, embed = false, display) => new Link(String(path), display, embed, "^" + String(sub).replace(/^\^/, "")),
    date: (v) => {
      if (v instanceof DateTime) return v;
      if (v instanceof Link) { const f = byPath.get(fold(v.path)); return (f && page(f).file.day) || null; }
      const now = DateTime.now(), day = now.startOf("day");
      const named = { now, today: day, tomorrow: day.plus({ days: 1 }), yesterday: day.minus({ days: 1 }), sow: day.startOf("week"), eow: day.endOf("week"), som: day.startOf("month"), eom: day.endOf("month"), soy: day.startOf("year"), eoy: day.endOf("year") }[fold(v)];
      if (named) return named;
      const d = DateTime.fromISO(v);
      return d.isValid ? d : null;
    },
    duration: (v) => (v instanceof Duration ? v : durations(v)),
    parse: (v) => value(String(v), true),
    compare, equal: (a, b) => compare(a, b) === 0,
    clone: (v) => (v && typeof v === "object" ? (Array.isArray(v) ? [...v] : { ...v }) : v),
    luxon: { DateTime, Duration },
  };
  const strict = (o, name) => new Proxy(o, { get(t, key) { if (key in t || typeof key === "symbol") return t[key]; throw new Error(`BloodVault has no ${name}.${key}`); } });
  const api = strict(dv, "dv");
  const absent = (name) => new Proxy(function () {}, {
    get(_, key) { if (typeof key === "symbol") return undefined; throw new Error(`BloodVault scripts cannot use ${name}`); },
    apply() { throw new Error(`BloodVault scripts cannot use ${name}`); },
    construct() { throw new Error(`BloodVault scripts cannot use ${name}`); },
  });
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const missing = ["app", "document", "window", "fetch", "moment", "require", "obsidian", "setTimeout", "setInterval", "customJS", "Notice"];

  globalThis.bvDataview = (m, done) => {
    if (m.op === "facts") {
      facts = m.notes;
      byPath = new Map(facts.map((f) => [fold(f.path), f]));
      done({ text: "", error: "", tasks: [] });
      return;
    }
    here = m.path;
    out = [];
    boxes = [];
    made = new Map();
    const finish = (error) => done({ text: error ? "" : out.join("\n\n"), error, tasks: error ? [] : boxes });
    const why = (e) => (e && e.message !== undefined ? String(e.message) : String(e)) || "unknown error";
    try {
      const script = new AsyncFunction("dv", ...missing, m.code);
      script.call({ container: absent("this.container"), component: absent("this.component") }, api, ...missing.map(absent)).then(() => finish(""), (e) => finish(why(e)));
    } catch (e) { finish(why(e)); }
  };
})();
