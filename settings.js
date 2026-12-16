import fs from "fs";
import path from "path";

const SETTINGS_FILE = path.resolve("./settings.json");

export const DEFAULT_SETTINGS = {
  alwaysOnline: true,
  viewOnce: true,
  viewOnceSelf: false,
  autoStatusSeen: true,
  autoRead: false,
  typingIndicator: true,
  aiReply: true,
  aiGroups: false,
  antiDelete: true,
  antiLink: false,
  welcomeMsg: false,
  publicMode: false
};

export function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) {
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2));
      return { ...DEFAULT_SETTINGS };
    }
    const raw = fs.readFileSync(SETTINGS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(nextSettings) {
  const merged = { ...DEFAULT_SETTINGS, ...nextSettings };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2));
  return merged;
}
