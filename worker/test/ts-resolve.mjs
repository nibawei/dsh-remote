/**
 * Resolve the Worker's extensionless relative imports from Node.
 *
 * `worker/src/*` is bundled by esbuild, which resolves `./theme` on its own, so
 * the sources do not carry `.ts` extensions. Node's ESM resolver never guesses,
 * so the test suite installs this hook (`module.register`) to try `.ts` and
 * `/index.ts` before giving up. Only relative specifiers are touched; every
 * other resolve is delegated untouched.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** @type {import("node:module").ResolveHook} */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const code = error?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith(".")) throw error;
    const base = new URL(specifier, context.parentURL);
    for (const candidate of [`${base.href}.ts`, `${base.href}/index.ts`]) {
      if (existsSync(fileURLToPath(candidate))) return { url: candidate, shortCircuit: true };
    }
    throw error;
  }
}
