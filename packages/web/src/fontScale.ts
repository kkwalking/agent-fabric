export const FONT_SCALE_OPTIONS = [90, 100, 115, 130] as const;
export type FontScale = (typeof FONT_SCALE_OPTIONS)[number];

const STORAGE_KEY = "agentfabric.fontScale";
// Desktop uses a different loopback port each launch. The renderer profile's
// host cookie survives those port changes, while localStorage is origin-scoped.
const COOKIE_PREFIX = `${STORAGE_KEY}=`;
export const FONT_SCALE_CHANGED = "agentfabric:font-scale-changed";
let fontScale: FontScale = 100;

export function getFontScale(): FontScale {
  return fontScale;
}

function applyFontScale(value: FontScale) {
  fontScale = value;
  document.documentElement.style.setProperty("--font-scale", String(value / 100));
}

export function restoreFontScale() {
  try {
    const cookie = document.cookie.split("; ")
      .find((entry) => entry.startsWith(COOKIE_PREFIX))?.slice(COOKIE_PREFIX.length);
    const stored = cookie ?? window.localStorage.getItem(STORAGE_KEY);
    applyFontScale(FONT_SCALE_OPTIONS.find((value) => String(value) === stored) ?? 100);
  } catch {
    applyFontScale(100);
  }
}

export function setFontScale(value: FontScale) {
  applyFontScale(value);
  try {
    document.cookie = `${COOKIE_PREFIX}${value}; Path=/; Max-Age=31536000; SameSite=Strict`;
    window.localStorage.setItem(STORAGE_KEY, String(value));
  } catch {
    // The current window still uses the selected size when storage is blocked.
  }
  window.dispatchEvent(new Event(FONT_SCALE_CHANGED));
}
