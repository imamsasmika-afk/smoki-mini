import fs from "fs";
import path from "path";

const BLOCKED_FILE = path.resolve("./blocked_chats.json");

export function loadBlockedChats() {
  try {
    if (!fs.existsSync(BLOCKED_FILE)) {
      fs.writeFileSync(BLOCKED_FILE, JSON.stringify([], null, 2));
      return [];
    }
    const raw = fs.readFileSync(BLOCKED_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveBlockedChats(list) {
  const unique = [...new Set((list || []).filter(Boolean))];
  fs.writeFileSync(BLOCKED_FILE, JSON.stringify(unique, null, 2));
  return unique;
}
