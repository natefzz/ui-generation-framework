/** Storage may be unavailable in private browsing or restricted environments. */
export function readViewerState(key: string): string | null {
  try {
    return localStorage.getItem(`agent-viewer:${key}`);
  } catch {
    return null;
  }
}

export function writeViewerState(key: string, value: string): void {
  try {
    localStorage.setItem(`agent-viewer:${key}`, value);
  } catch {
    // Keep the viewer usable even when browser storage is unavailable.
  }
}
