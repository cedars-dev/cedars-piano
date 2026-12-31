// Resolve at runtime for the standalone module. A URL object as the base
// keeps Turbopack from copying the entire directory for engine-only imports.
export function sampleUrl(path: string) {
  return new URL("../samples/" + path, new URL(import.meta.url)).href;
}
