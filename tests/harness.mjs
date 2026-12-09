// Test harness: load the real QuickJS-ESM mod sources under Node with mocked
// `herdr` / `gpui-kit` / `gpui-base` / `fs/promises` modules, and explicitly
// shadow globals that do not exist in QuickJS so accidental use fails loudly.
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MOD_DIR = path.resolve(HERE, "../mods/loupe");

// Symbols absent in QuickJS: any attempt to use them inside mod code throws.
export const FORBIDDEN_GLOBALS = [
  "Buffer", "URL", "TextDecoder", "TextEncoder", "atob", "btoa",
  "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "process",
];

const MODULE_CACHE = new Map();

/** Create a sandboxed context with forbidden globals shadowed to throwing stubs. */
export function makeContext(extraGlobals = {}) {
  const sandbox = {
    console,
    Math, JSON, Date, Promise, Set, Map, WeakMap, WeakSet, Array, Object,
    Number, String, Boolean, RegExp, Error, TypeError, RangeError,
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array,
    DataView, ArrayBuffer, Symbol, BigInt, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, ...extraGlobals,
  };
  for (const name of FORBIDDEN_GLOBALS) {
    sandbox[name] = new Proxy(function () {}, {
      apply() { throw new Error(`QuickJS-forbidden global used: ${name}`); },
      construct() { throw new Error(`QuickJS-forbidden global constructed: ${name}`); },
      get(_t, prop) {
        if (prop === Symbol.toPrimitive || prop === "toString") return () => { throw new Error(`QuickJS-forbidden global used: ${name}`); };
        throw new Error(`QuickJS-forbidden global accessed: ${name}.${String(prop)}`);
      },
    });
  }
  const context = vm.createContext(sandbox);
  context.__harnessId = `ctx-${++CTX_COUNTER}`;
  return context;
}
let CTX_COUNTER = 0;

/**
 * Load a mod source file as a SourceTextModule in the given context.
 * `mocks` maps specifier -> namespace object. `context` must be a vm context.
 * Pass `fresh: true` to bypass the per-context cache (useful for mutating mocks).
 */
export async function loadModule(relPath, context, mocks, { fresh = false } = {}) {
  const key = `${context.__harnessId || "ctx"}:${relPath}`;
  if (!fresh && MODULE_CACHE.has(key)) return MODULE_CACHE.get(key);
  const file = path.join(MOD_DIR, relPath);
  const code = fs.readFileSync(file, "utf8");
  const mod = new vm.SourceTextModule(code, {
    context,
    identifier: file,
    initializeImportMeta(meta) { meta.url = `file://${file}`; },
  });
  const builtin = {
    "gpui-kit": mocks["gpui-kit"] || {},
    "gpui-base": mocks["gpui-base"] || {},
    herdr: mocks.herdr || {},
    "fs/promises": mocks["fs/promises"] || {},
  };
  await mod.link(async (specifier) => {
    if (builtin[specifier]) {
      return new vm.SyntheticModule(Object.keys(builtin[specifier]), function () {
        for (const k of Object.keys(builtin[specifier])) this.setExport(k, builtin[specifier][k]);
      }, { context, identifier: specifier });
    }
    if (specifier.startsWith("./")) {
      const child = await loadModule(path.posix.normalize(path.posix.join(path.dirname(relPath), specifier)), context, mocks);
      return child;
    }
    throw new Error(`unexpected import: ${specifier}`);
  });
  await mod.evaluate();
  if (!fresh) MODULE_CACHE.set(key, mod);
  return mod;
}

/** A no-op fluent element used by main.js tests; records calls for assertions. */
export function makeElementRecorder(log) {
  const el = new Proxy({}, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      return (...args) => { log.push([String(prop), ...args]); return el; };
    },
  });
  return el;
}
