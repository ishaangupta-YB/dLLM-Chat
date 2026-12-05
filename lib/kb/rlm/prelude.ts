// Guest-side prelude evaluated once in every RLM VM. It captures the single
// host bridge (__rlm_host), removes it from the global object, and defines
// frozen, non-writable capability functions over it. Everything the guest can
// do outside pure computation goes through __rlm_host(name, argsJson), which
// the host validates with zod (lib/kb/rlm/primitives.ts).
//
// Results that are large stay host-side: the guest gets a Handle stub that
// prints as `$hits_3: Array(120) [ … ]` and materialises with expand() or
// the array-like helpers (h.slice, h.map, h.filter, for..of).

export const GUEST_INTERNALS = ['__rlm_begin', '__rlm_take', '__rlm_fmt', '__rlm_vars'] as const;

export const PRELUDE = String.raw`
(function () {
  'use strict';
  var G = globalThis;
  var H = G.__rlm_host;
  var SEED = G.__rlm_seed >>> 0;
  delete G.__rlm_host;
  delete G.__rlm_seed;
  var JP = JSON.parse, JS = JSON.stringify, OF = Object.freeze, ODP = Object.defineProperty, AIA = Array.isArray, PX = G.Proxy;
  var INDEX = /^(?:0|[1-9][0-9]*)$/;
  var OUT_CAP = 200000;
  var out = [], outLen = 0, clipped = false;
  var SUBMIT = OF({ __rlm_submit: true, toString: function () { return 'submitted'; } });

  function Failed(msg) { this.error = String(msg); OF(this); }
  Failed.prototype.failed = true;
  Failed.prototype.toString = function () { return 'Failed(' + this.error + ')'; };
  Failed.prototype.toJSON = function () { return { failed: true, error: this.error }; };
  OF(Failed.prototype); OF(Failed);

  function Handle(meta) {
    this.$handle = meta.id; this.kind = meta.kind; this.length = meta.length; this.preview = meta.preview;
    OF(this);
  }
  Handle.prototype.toJSON = function () { return { $handle: this.$handle }; };
  Handle.prototype.slice = function (a, b) {
    a = a == null ? 0 : a; b = b == null ? this.length : b;
    if (a < 0) a = Math.max(0, this.length + a);
    if (b < 0) b = Math.max(0, this.length + b);
    return expand(this, { offset: a, limit: Math.max(0, b - a) });
  };
  Handle.prototype.all = function () { return expand(this, { offset: 0, limit: this.length }); };
  Handle.prototype.at = function (i) { var r = expand(this, { offset: i < 0 ? this.length + i : i, limit: 1 }); return AIA(r) ? r[0] : r; };
  ['map', 'filter', 'forEach', 'find', 'findIndex', 'some', 'every', 'reduce', 'flatMap', 'includes', 'indexOf', 'join', 'concat'].forEach(function (m) {
    Handle.prototype[m] = function () { var a = this.all(); return AIA(a) ? a[m].apply(a, arguments) : a; };
  });
  Handle.prototype[Symbol.iterator] = function () { var a = this.all(); return (AIA(a) ? a : [])[Symbol.iterator](); };
  OF(Handle.prototype); OF(Handle);

  function revive(v) {
    if (AIA(v)) { for (var i = 0; i < v.length; i++) v[i] = revive(v[i]); return v; }
    if (v && typeof v === 'object') {
      if (v.__failed !== undefined && Object.keys(v).length === 1) return new Failed(v.__failed);
      if (v.__handle && Object.keys(v).length === 1) return bindHandle(v.__handle);
    }
    return v;
  }
  function bindHandle(meta) {
    // Index access ($hits_3[0]) works like an array: fetched host-side on demand.
    var h = new PX(new Handle(meta), {
      get: function (t, k) {
        if (typeof k === 'string' && INDEX.test(k)) { var i = +k; return i < t.length ? t.at(i) : undefined; }
        return t[k];
      },
    });
    try { ODP(G, '$' + meta.id, { value: h, writable: true, configurable: true, enumerable: false }); } catch (e) {}
    return h;
  }
  function call(name, args) {
    var raw = H(name, JS(args, function (k, v) { return v === undefined ? null : v; }));
    var r = JP(raw);
    if (r.submitted) throw SUBMIT;
    if (!r.ok) return new Failed(r.error);
    if (r.handle) return bindHandle(r.handle);
    return revive(r.value);
  }

  function clip(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }
  function fmtShort(v) {
    if (typeof v === 'string') return JS(clip(v, 80));
    if (v && typeof v === 'object') {
      if (v instanceof Handle) return '$' + v.$handle;
      if (v instanceof Failed) return v.toString();
      if (AIA(v)) return 'Array(' + v.length + ')';
      var keys = Object.keys(v);
      var parts = [];
      for (var i = 0; i < keys.length && i < 6; i++) {
        var x = v[keys[i]];
        parts.push(keys[i] + ': ' + (x && typeof x === 'object' ? (AIA(x) ? 'Array(' + x.length + ')' : '{…}') : typeof x === 'string' ? JS(clip(x, 60)) : String(x)));
      }
      return '{' + parts.join(', ') + (keys.length > 6 ? ', …' : '') + '}';
    }
    return String(v);
  }
  function replacer(k, v) {
    if (v instanceof Handle) return '$' + v.$handle + ' (Array(' + v.length + '), use expand)';
    if (v instanceof Failed) return v.toString();
    if (typeof v === 'string' && v.length > 2000) return clip(v, 2000) + ' [' + v.length + ' chars]';
    if (typeof v === 'bigint') return String(v);
    if (v instanceof Map) { var o = {}; v.forEach(function (val, key) { o[String(key)] = val; }); return o; }
    if (v instanceof Set) return Array.from(v);
    if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    return v;
  }
  function fmt(v, nested) {
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    if (typeof v === 'string') return nested ? JS(v) : v;
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
    if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (typeof v === 'symbol') return v.toString();
    if (v instanceof Handle) {
      var pv = [];
      var prev = v.preview || [];
      for (var i = 0; i < prev.length; i++) pv.push(fmtShort(prev[i]));
      return '$' + v.$handle + ': ' + (v.kind === 'text' ? 'Text' : 'Array') + '(' + v.length + ') [' + pv.join(', ') + (v.length > prev.length ? ', …' : '') + ']  (expand($' + v.$handle + ', {offset, limit}) to see more)';
    }
    if (v instanceof Failed) return v.toString();
    if (v instanceof Error) return v.name + ': ' + v.message;
    if (AIA(v) && v.length > 20) {
      var head = [];
      for (var j = 0; j < 5; j++) head.push(fmtShort(v[j]));
      return 'Array(' + v.length + ') [' + head.join(', ') + ', …]  (print a slice to see more)';
    }
    try { var s = JS(v, replacer); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
  }
  function write(s) {
    if (clipped) return;
    if (outLen + s.length + 1 > OUT_CAP) { out.push(s.slice(0, Math.max(0, OUT_CAP - outLen))); clipped = true; outLen = OUT_CAP; return; }
    out.push(s); outLen += s.length + 1;
  }
  function log() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(fmt(arguments[i], false));
    write(parts.join(' '));
  }
  var console_ = OF({ log: log, info: log, warn: log, error: log, debug: log });

  var s = SEED || 1;
  function random() {
    s = (s + 0x6d2b79f5) >>> 0;
    var t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  ODP(Math, 'random', { value: random, writable: false, configurable: false });

  // QuickJS has no Intl: give toLocaleString en-US digit grouping (1,008,000).
  function groupDigits(n, opts) {
    if (typeof n !== 'number' || !isFinite(n)) return String(n);
    var max = opts && opts.maximumFractionDigits != null ? opts.maximumFractionDigits : 3;
    var min = opts && opts.minimumFractionDigits != null ? opts.minimumFractionDigits : 0;
    var parts = Math.abs(n).toFixed(Math.max(min, Math.min(20, max))).split('.');
    var frac = (parts[1] || '').replace(/0+$/, '');
    while (frac.length < min) frac += '0';
    var int = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (n < 0 ? '-' : '') + int + (frac ? '.' + frac : '');
  }
  ODP(Number.prototype, 'toLocaleString', { value: function (_l, o) { return groupDigits(Number(this), o); }, writable: false, configurable: false });

  function expand(h, o) { return call('expand', [h && h.$handle ? h.$handle : String(h).replace(/^\$/, ''), o || {}]); }
  var kb = OF({
    list: function (o) { return call('kb.list', [o || {}]); },
    outline: function (docId) { return call('kb.outline', [docId]); },
    read: function (docId, range, o) { return call('kb.read', [docId, range == null ? null : range, o || {}]); },
    grep: function (pattern, o) { return call('kb.grep', [pattern, o || {}]); },
    bm25: function (q, o) { return call('kb.bm25', [q, o || {}]); },
    semantic: function (q, o) { return call('kb.semantic', [q, o || {}]); },
    hybrid: function (q, o) { return call('kb.hybrid', [q, o || {}]); },
    neighbors: function (span, o) { return call('kb.neighbors', [span, o || {}]); },
  });
  function llm(prompt, spans, o) { return call('llm', [prompt, spans === undefined ? null : spans, o || {}]); }
  function llm_map(prompt, items, o) { return call('llm_map', [prompt, items, o || {}]); }
  function rlm(task, spans, o) { return call('rlm', [task, spans === undefined ? null : spans, o || {}]); }
  function cite(a, b, c, d) { return call('cite', [a === undefined ? null : a, b === undefined ? null : b, c === undefined ? null : c, d === undefined ? null : d]); }
  function note(key, value, op) { return call('note', [key, value === undefined ? null : value, op || (value == null ? 'remove' : 'set')]); }
  function submit(value) { call('submit', [value === undefined ? null : value]); throw SUBMIT; }
  function isFailed(x) { return x instanceof Failed; }

  var api = { kb: kb, expand: expand, llm: llm, llm_map: llm_map, rlm: rlm, cite: cite, note: note, submit: submit,
    print: log, console: console_, Failed: Failed, isFailed: isFailed };
  var names = Object.keys(api);
  for (var n = 0; n < names.length; n++) {
    var f = api[names[n]];
    if (typeof f === 'function' && f !== Failed) OF(f);
    ODP(G, names[n], { value: f, writable: false, configurable: false, enumerable: false });
  }

  var BASE = {};
  function userVars() {
    return Object.getOwnPropertyNames(G).filter(function (k) { return !BASE[k] && k.charAt(0) !== '$' && k.indexOf('__rlm_') !== 0; });
  }
  function vars() {
    var ks = userVars();
    var lines = [];
    for (var i = 0; i < ks.length; i++) {
      var v = G[ks[i]];
      var t = v === null ? 'null' : AIA(v) ? 'Array(' + v.length + ')' : v instanceof Handle ? 'Handle(' + v.length + ')' : typeof v === 'string' ? 'string(' + v.length + ')' : typeof v;
      lines.push(ks[i] + ': ' + t + ' = ' + clip(fmtShort(v), 100));
    }
    return lines.length ? lines.join('\n') : '(no variables yet)';
  }
  ODP(G, 'vars', { value: OF(vars), writable: false, configurable: false, enumerable: false });

  var internals = {
    __rlm_begin: function () { out = []; outLen = 0; clipped = false; },
    __rlm_take: function () { return JS({ out: out.join('\n'), clipped: clipped }); },
    __rlm_fmt: function (v) { return fmt(v, false); },
    __rlm_vars: function () { return JS(userVars()); },
  };
  Object.keys(internals).forEach(function (k) { ODP(G, k, { value: OF(internals[k]), writable: false, configurable: false, enumerable: false }); });
  Object.getOwnPropertyNames(G).forEach(function (k) { BASE[k] = true; });
})();
`;
