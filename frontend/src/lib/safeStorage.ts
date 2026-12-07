// localStorage that never throws. Browsers that block site data (a Chrome setting,
// some privacy extensions, school or work browsers) throw on every access, which
// used to crash rooms with "Application error". There, values live in memory for
// this page instead: everything works, it just doesn't last past a reload.

const memory = new Map<string, string>();

export function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    memory.set(key, value);
  }
}

export function removeStored(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    memory.delete(key);
  }
}
