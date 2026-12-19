// Test harness for lib/sebi-ipo-automation.ts.
//
// Loads the real module with three dependencies replaced:
//   - "server-only"           -> empty module
//   - "@/lib/supabase-admin"  -> object that throws if any DB call is made
//   - "pdf-parse"             -> returns the bytes after the "%PDF-" header
//                                line as text, so tests control PDF content
// "@/..." imports are resolved to the project's .ts files.
// The global fetch is replaced per test; no network is used.

import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const dataModule = source =>
  `data:text/javascript,${encodeURIComponent(source)}`;

const STUBS = {
  "server-only": dataModule("export {};"),
  "@/lib/supabase-admin": dataModule(`
    export const supabaseAdmin = new Proxy({}, {
      get(_target, property) {
        throw new Error("Database access is not allowed in tests: " + String(property));
      },
    });
  `),
  "pdf-parse": dataModule(`
    export default async function pdfParse(buffer) {
      const text = Buffer.from(buffer).toString("latin1").replace(/^%PDF-[^\\n]*\\n/, "");
      return { text };
    }
  `),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) {
      return { url: STUBS[specifier], shortCircuit: true };
    }

    if (specifier.startsWith("@/")) {
      const file = path.join(root, `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(file).href, context);
    }

    return nextResolve(specifier, context);
  },
});

/** Installs a fake fetch. `routes` maps absolute URL -> Response factory. */
export function installFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;

  globalThis.fetch = async input => {
    const url = typeof input === "string" ? input : input.url;
    calls.push(url);

    const route = routes[url];
    if (!route) throw new Error(`Unexpected network request in test: ${url}`);

    return route();
  };

  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

export const htmlResponse = html => () =>
  new Response(html, { status: 200, headers: { "content-type": "text/html" } });

export const pdfResponse = text => () =>
  new Response(Buffer.from(`%PDF-1.4\n${text}`, "latin1"), {
    status: 200,
    headers: { "content-type": "application/pdf" },
  });

export async function loadAutomation() {
  return import(pathToFileURL(path.join(root, "lib/sebi-ipo-automation.ts")).href);
}
