// FILE: windowIdentity.ts
// Purpose: Tells Synara windows apart on the taskbar: "Synara — <computer>" titles and the
//          Windows taskbar overlay that stands in for the app badge.
// Layer: Desktop main-process helpers (pure, unit-tested).

export const WINDOW_TITLE_SEPARATOR = " — ";
const MAX_HOST_LABEL_LENGTH = 100;

/**
 * Builds the native window title from the renderer's document title. The renderer only
 * contributes the computer name after the separator; the app name always comes from the
 * desktop identity, so a page can never retitle the window as something else.
 */
export function resolveDesktopWindowTitle(appName: string, rendererTitle: string): string {
  const index = rendererTitle.indexOf(WINDOW_TITLE_SEPARATOR);
  if (index < 0) return appName;
  const host = rendererTitle
    .slice(index + WINDOW_TITLE_SEPARATOR.length)
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, MAX_HOST_LABEL_LENGTH)
    .trim();
  return host ? `${appName}${WINDOW_TITLE_SEPARATOR}${host}` : appName;
}

/**
 * A 16×16 BGRA dot for `BrowserWindow.setOverlayIcon`: Windows has no numeric app badge,
 * so the overlay marks unread work on the taskbar button while the count goes in its
 * accessible description.
 */
export function createUnreadOverlayBitmap(size = 16): Buffer {
  const buffer = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2 - 0.5;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const distance = Math.hypot(x - center, y - center);
      // One pixel of anti-aliasing at the rim.
      const alpha = Math.max(0, Math.min(1, radius - distance + 0.5));
      if (alpha === 0) continue;
      const offset = (y * size + x) * 4;
      const a = Math.round(alpha * 255);
      // Premultiplied BGRA, #E5484D.
      buffer[offset] = Math.round(0x4d * alpha);
      buffer[offset + 1] = Math.round(0x48 * alpha);
      buffer[offset + 2] = Math.round(0xe5 * alpha);
      buffer[offset + 3] = a;
    }
  }
  return buffer;
}

export function describeUnreadOverlay(count: number): string {
  return count === 1 ? "1 unread notification" : `${count} unread notifications`;
}
