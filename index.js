import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadContentFromMessage
} from "@whiskeysockets/baileys";
import pino from "pino";
import readline from "readline";
import { config } from "./config.js";
import { loadSettings, saveSettings } from "./settings.js";
import { loadBlockedChats, saveBlockedChats } from "./blocked_chats.js";

const execFileAsync = promisify(execFile);

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});
const question = (q) => new Promise((res) => rl.question(q, res));

const SAVED_PHOTO_DIR = path.resolve("./saved_photos");
const SAVED_VIDEO_DIR = path.resolve("./saved_videos");
const TMP_DIR = path.resolve("./.tmp_media");

for (const dir of [SAVED_PHOTO_DIR, SAVED_VIDEO_DIR, TMP_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const MENU_PHOTO_CANDIDATES = [
  path.resolve("./assets/menu.jpg"),
  path.resolve("./assets/menu.jpeg"),
  path.resolve("./assets/menu.png"),
  path.resolve("./menu.jpg"),
  path.resolve("./menu.png")
];

const FALLBACK_MENU_PHOTO_URL = "https://picsum.photos/1200/675";

let botSettings = loadSettings();
let blockedChats = loadBlockedChats();
let onlineInterval = null;
const startTime = Date.now();
const chatHistory = new Map();
const messageCache = new Map();
const statusMediaCache = new Map();

function formatUptime(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}h ${m}m ${s}s`;
}

function normalizeUserId(jid = "") {
  return String(jid).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
}

function toUserJid(rawJid = "") {
  const num = normalizeUserId(rawJid);
  return num ? `${num}@s.whatsapp.net` : null;
}

function normalizeChatJid(rawInput = "", currentFrom = "") {
  const trimmed = (rawInput || "").trim();
  if (!trimmed || ["here", "this", "chat"].includes(trimmed.toLowerCase())) {
    return currentFrom;
  }
  if (trimmed.endsWith("@s.whatsapp.net") || trimmed.endsWith("@g.us") || trimmed.endsWith("@lid")) {
    return trimmed;
  }
  const digits = normalizeUserId(trimmed);
  if (!digits) return null;
  return `${digits}@s.whatsapp.net`;
}

function isChatBlocked(jid = "") {
  if (!jid) return false;
  if (blockedChats.includes(jid)) return true;
  const targetNum = normalizeUserId(jid);
  if (!targetNum) return false;
  return blockedChats.some((b) => normalizeUserId(b) === targetNum);
}

function getLinkedTargetJid(sock) {
  const rawId = sock?.user?.id || "";
  const num = normalizeUserId(rawId);
  return num ? `${num}@s.whatsapp.net` : null;
}

function isLinkedAccountUser(sock, msg) {
  if (msg?.key?.fromMe === true) return true;

  const senderRaw = msg?.key?.participant || msg?.key?.remoteJid || "";
  const senderId = normalizeUserId(senderRaw);
  const linkedPhoneId = normalizeUserId(sock?.user?.id || "");
  const linkedLidId = normalizeUserId(sock?.user?.lid || "");

  if (!senderId) return false;
  if (linkedPhoneId && senderId === linkedPhoneId) return true;
  if (linkedLidId && senderId === linkedLidId) return true;

  return false;
}

function extractText(message) {
  if (!message) return "";
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.ephemeralMessage?.message?.conversation ||
    message.ephemeralMessage?.message?.extendedTextMessage?.text ||
    message.ephemeralMessage?.message?.imageMessage?.caption ||
    message.ephemeralMessage?.message?.videoMessage?.caption ||
    message.viewOnceMessage?.message?.conversation ||
    message.viewOnceMessage?.message?.extendedTextMessage?.text ||
    message.viewOnceMessage?.message?.imageMessage?.caption ||
    message.viewOnceMessage?.message?.videoMessage?.caption ||
    message.viewOnceMessageV2?.message?.conversation ||
    message.viewOnceMessageV2?.message?.extendedTextMessage?.text ||
    message.viewOnceMessageV2?.message?.imageMessage?.caption ||
    message.viewOnceMessageV2?.message?.videoMessage?.caption ||
    ""
  );
}

function getContextInfo(msg) {
  return (
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.stickerMessage?.contextInfo ||
    null
  );
}

function getQuotedText(msg) {
  const quoted = getContextInfo(msg)?.quotedMessage;
  if (!quoted) return "";
  return extractText(quoted).trim();
}

function findImageMessage(message) {
  if (!message) return null;
  const candidates = [
    message.imageMessage,
    message.viewOnceMessage?.message?.imageMessage,
    message.viewOnceMessageV2?.message?.imageMessage,
    message.viewOnceMessageV2Extension?.message?.imageMessage,
    message.ephemeralMessage?.message?.imageMessage,
    message.ephemeralMessage?.message?.viewOnceMessage?.message?.imageMessage,
    message.ephemeralMessage?.message?.viewOnceMessageV2?.message?.imageMessage
  ];
  return candidates.find((img) => Boolean(img)) || null;
}

function findVideoMessage(message) {
  if (!message) return null;
  const candidates = [
    message.videoMessage,
    message.viewOnceMessage?.message?.videoMessage,
    message.viewOnceMessageV2?.message?.videoMessage,
    message.viewOnceMessageV2Extension?.message?.videoMessage,
    message.ephemeralMessage?.message?.videoMessage,
    message.ephemeralMessage?.message?.viewOnceMessage?.message?.videoMessage,
    message.ephemeralMessage?.message?.viewOnceMessageV2?.message?.videoMessage
  ];
  return candidates.find((vid) => Boolean(vid)) || null;
}

function findStickerMessage(message) {
  if (!message) return null;
  return (
    message.stickerMessage ||
    message.ephemeralMessage?.message?.stickerMessage ||
    null
  );
}

function findViewOnceImageMessage(message) {
  if (!message) return null;
  const candidates = [
    message.viewOnceMessage?.message?.imageMessage,
    message.viewOnceMessageV2?.message?.imageMessage,
    message.viewOnceMessageV2Extension?.message?.imageMessage,
    message.ephemeralMessage?.message?.viewOnceMessage?.message?.imageMessage,
    message.ephemeralMessage?.message?.viewOnceMessageV2?.message?.imageMessage,
    message.imageMessage?.viewOnce ? message.imageMessage : null
  ];
  return candidates.find((img) => Boolean(img)) || null;
}

function getQuotedImageMessage(msg) {
  const ctx = getContextInfo(msg);
  if (!ctx?.quotedMessage) return null;
  return findImageMessage(ctx.quotedMessage);
}

function getQuotedStickerMessage(msg) {
  const ctx = getContextInfo(msg);
  if (!ctx?.quotedMessage) return null;
  return findStickerMessage(ctx.quotedMessage);
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function imageToWebpBuffer(imageBuf) {
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inPath = path.join(TMP_DIR, `in_${stamp}.jpg`);
  const outPath = path.join(TMP_DIR, `out_${stamp}.webp`);
  fs.writeFileSync(inPath, imageBuf);

  try {
    await execFileAsync("ffmpeg", [
      "-y",
      "-i",
      inPath,
      "-vf",
      "scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
      "-c:v",
      "libwebp",
      "-lossless",
      "0",
      "-q:v",
      "80",
      "-preset",
      "default",
      "-loop",
      "0",
      "-an",
      outPath
    ]);
    if (fs.existsSync(outPath)) {
      const webpBuf = fs.readFileSync(outPath);
      if (webpBuf.length > 100) return webpBuf;
    }
  } catch (err) {
    console.error("[FFMPEG STICKER ERROR]:", err.message);
  } finally {
    try { if (fs.existsSync(inPath)) fs.unlinkSync(inPath); } catch {}
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
  }

  return null;
}

async function webpToPngBuffer(webpBuf) {
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inPath = path.join(TMP_DIR, `in_${stamp}.webp`);
  const outPath = path.join(TMP_DIR, `out_${stamp}.png`);
  fs.writeFileSync(inPath, webpBuf);

  try {
    await execFileAsync("ffmpeg", ["-y", "-i", inPath, outPath]);
    if (fs.existsSync(outPath)) {
      const pngBuf = fs.readFileSync(outPath);
      if (pngBuf.length > 0) return pngBuf;
    }
  } catch {}
  finally {
    try { if (fs.existsSync(inPath)) fs.unlinkSync(inPath); } catch {}
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
  }

  return null;
}

async function handlePhotoToSticker(sock, msg, from) {
  const targetImg = getQuotedImageMessage(msg) || findImageMessage(msg.message);
  if (!targetImg) {
    await sock.sendMessage(
      from,
      { text: `Reply to a photo using \`${config.prefix}s\` or \`${config.prefix}sticker\`.` },
      { quoted: msg }
    );
    return;
  }

  try {
    const stream = await downloadContentFromMessage(targetImg, "image");
    const imgBuf = await streamToBuffer(stream);
    const webpBuf = await imageToWebpBuffer(imgBuf);

    if (!webpBuf) {
      await sock.sendMessage(
        from,
        { text: `⚠️ Sticker hadanna Termux wala \`ffmpeg\` one. Run: \`pkg install ffmpeg libwebp\`` },
        { quoted: msg }
      );
      return;
    }

    await sock.sendMessage(from, { sticker: webpBuf }, { quoted: msg });
  } catch (err) {
    console.error("[STICKER ERROR]:", err.message);
    await sock.sendMessage(from, { text: `❌ Sticker conversion failed: ${err.message}` }, { quoted: msg });
  }
}

async function handleStickerToPhoto(sock, msg, from) {
  const targetSticker = getQuotedStickerMessage(msg) || findStickerMessage(msg.message);
  if (!targetSticker) {
    await sock.sendMessage(
      from,
      { text: `Reply to a sticker with \`${config.prefix}toimg\` to convert it to a photo.` },
      { quoted: msg }
    );
    return;
  }

  try {
    const stream = await downloadContentFromMessage(targetSticker, "sticker");
    const stickerBuf = await streamToBuffer(stream);
    const pngBuf = await webpToPngBuffer(stickerBuf);

    await sock.sendMessage(
      from,
      {
        image: pngBuf || stickerBuf,
        caption: `🖼️ *Sticker -> Photo*`
      },
      { quoted: msg }
    );
  } catch (err) {
    console.error("[TOIMG ERROR]:", err.message);
    await sock.sendMessage(from, { text: `❌ Failed to convert sticker: ${err.message}` }, { quoted: msg });
  }
}

async function cacheStatusMessage(msg) {
  const stanzaId = msg?.key?.id;
  if (!stanzaId || !msg?.message) return;

  const senderRaw = msg?.key?.participant || msg?.participant || "";
  const senderJid = toUserJid(senderRaw) || senderRaw;

  const imgMsg = findImageMessage(msg.message);
  const vidMsg = findVideoMessage(msg.message);
  const textCaption = extractText(msg.message).trim();

  if (imgMsg) {
    try {
      const stream = await downloadContentFromMessage(imgMsg, "image");
      const buffer = await streamToBuffer(stream);
      statusMediaCache.set(stanzaId, {
        type: "image",
        buffer,
        caption: imgMsg.caption || textCaption || "",
        senderJid,
        timestamp: Date.now()
      });
    } catch {}
  } else if (vidMsg) {
    try {
      const stream = await downloadContentFromMessage(vidMsg, "video");
      const buffer = await streamToBuffer(stream);
      statusMediaCache.set(stanzaId, {
        type: "video",
        buffer,
        caption: vidMsg.caption || textCaption || "",
        senderJid,
        timestamp: Date.now()
      });
    } catch {}
  } else if (senderJid) {
    statusMediaCache.set(stanzaId, {
      type: "text",
      text: textCaption,
      senderJid,
      timestamp: Date.now()
    });
  }

  if (statusMediaCache.size > 200) {
    const oldest = statusMediaCache.keys().next().value;
    statusMediaCache.delete(oldest);
  }
}

function getMenuPhotoBuffer() {
  for (const p of MENU_PHOTO_CANDIDATES) {
    if (fs.existsSync(p)) {
      try {
        return fs.readFileSync(p);
      } catch {}
    }
  }
  return null;
}

async function fetchFallbackPhotoBuffer() {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch(FALLBACK_MENU_PHOTO_URL);
    if (!res.ok) return null;
    const arrBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function buildPrettyMenu(prefix, uptimeStr) {
  const p = prefix;
  return [
    `✦•······················•✦`,
    `   ✨ *${config.botName.toUpperCase()}* ✨`,
    `✦•······················•✦`,
    ``,
    `╭─〔 🪪 *SYSTEM INFO* 〕`,
    `│ 👑 *Owner:* ${config.ownerName}`,
    `│ ⚡ *Prefix:* \`${p}\` _(or type \`menu\`)_`,
    `│ 🕒 *Uptime:* ${uptimeStr}`,
    `│ 🧠 *AI:* Smoki AI`,
    `│ 🌐 *Mode:* ${botSettings.publicMode ? "PUBLIC 🌍" : "PRIVATE 🔒"}`,
    `╰────────────────────`,
    ``,
    `╭─〔 🚀 *MAIN COMMANDS* 〕`,
    `│ ▸ \`${p}ping\` — Latency check`,
    `│ ▸ \`${p}alive\` — Bot status card`,
    `│ ▸ \`menu\` / \`${p}menu\` — Menu with photo`,
    `│ ▸ \`${p}say <text>\` — Echo message`,
    `│ ▸ \`save\` (on status reply) — Save to poster chat`,
    `│ ▸ \`${p}save\` — Save photo / view-once`,
    `│ ▸ \`${p}sticker\` / \`${p}s\` — Photo to sticker`,
    `│ ▸ \`${p}toimg\` — Sticker to photo`,
    `│ ▸ \`${p}tagall [msg]\` — Tag group members`,
    `╰────────────────────`,
    ``,
    `╭─〔 🧠 *AI & TOOLS* 〕`,
    `│ ▸ \`${p}ai <text>\` — Ask Smoki AI`,
    `│ ▸ \`${p}clear\` — Reset chat AI memory`,
    `│ ▸ \`${p}tr <lang> [text]\` — Translate text`,
    `│ ▸ \`${p}sum [text]\` — Summarize text`,
    `╰────────────────────`,
    ``,
    `╭─〔 🛠️ *UTILITY & CHAT* 〕`,
    `│ ▸ \`${p}vv\` — Unlock replied view-once`,
    `│ ▸ \`${p}dp\` — Get profile picture`,
    `│ ▸ \`${p}del\` — Delete replied message`,
    `│ ▸ \`${p}jid\` — Show chat / user JID`,
    `│ ▸ \`${p}restart\` — Restart bot process`,
    `│ ▸ \`blockchat\` / \`${p}blockchat\` — Block chat`,
    `│ ▸ \`unblockchat\` / \`${p}unblockchat\` — Unblock`,
    `│ ▸ \`${p}blocked\` — List blocked chats`,
    `╰────────────────────`,
    ``,
    `╭─〔 ⚙️ *SETTINGS* 〕`,
    `│ ▸ \`${p}settings\` — View all toggles`,
    `│ ▸ \`${p}set <opt> <on|off>\` — Switch option`,
    `╰────────────────────`
  ].join("\n");
}

function buildPrettyAlive(prefix, uptimeStr) {
  return [
    `✦•······················•✦`,
    `   ⚡ *${config.botName.toUpperCase()} ONLINE* ⚡`,
    `✦•······················•✦`,
    `│`,
    `│ 👑 *Owner:* ${config.ownerName}`,
    `│ 🕒 *Uptime:* ${uptimeStr}`,
    `│ 🎛️ *Prefix:* \`${prefix}\``,
    `│ 🌐 *Mode:* ${botSettings.publicMode ? "PUBLIC 🌍" : "PRIVATE 🔒"}`,
    `│ 🧠 *AI:* Smoki AI (${botSettings.aiReply ? "ON ✅" : "OFF ❌"})`,
    `│ 👁️ *View Once:* ${botSettings.viewOnce ? "ON ✅" : "OFF ❌"}`,
    `│ 🛡️ *Anti-Delete:* ${botSettings.antiDelete ? "ON ✅" : "OFF ❌"}`,
    `│ 🚫 *Blocked Chats:* ${blockedChats.length}`,
    `│`,
    `╰────────────────────────╯`
  ].join("\n");
}

async function sendStyledMenu(sock, from, msg) {
  const caption = buildPrettyMenu(config.prefix, formatUptime(Date.now() - startTime));
  const localPhoto = getMenuPhotoBuffer();
  const photoBuf = localPhoto || (await fetchFallbackPhotoBuffer());

  if (photoBuf) {
    await sock.sendMessage(
      from,
      {
        image: photoBuf,
        caption
      },
      { quoted: msg }
    );
  } else {
    await sock.sendMessage(from, { text: caption }, { quoted: msg });
  }
}

function startAlwaysOnline(sock) {
  if (onlineInterval) {
    clearInterval(onlineInterval);
    onlineInterval = null;
  }

  const pushPresence = async () => {
    if (!botSettings.alwaysOnline) return;
    try {
      await sock.sendPresenceUpdate("available");
    } catch {}
  };

  pushPresence();
  onlineInterval = setInterval(pushPresence, 25000);
}

async function cacheIncomingMessage(msg, from) {
  if (!botSettings.antiDelete || !msg?.key?.id || msg.key.fromMe) return;
  if (isChatBlocked(from)) return;

  const sender = msg.key.participant || from;
  const text = extractText(msg.message).trim();
  const imgMsg = findImageMessage(msg.message);

  let imageBuffer = null;
  let caption = "";
  if (imgMsg) {
    try {
      const stream = await downloadContentFromMessage(imgMsg, "image");
      imageBuffer = await streamToBuffer(stream);
      caption = imgMsg.caption || "";
    } catch {}
  }

  if (!text && !imageBuffer) return;

  messageCache.set(msg.key.id, {
    from,
    sender,
    text,
    imageBuffer,
    caption,
    timestamp: Date.now()
  });

  if (messageCache.size > 300) {
    const oldestKey = messageCache.keys().next().value;
    messageCache.delete(oldestKey);
  }
}

async function handleAntiDelete(sock, updates) {
  if (!botSettings.antiDelete) return;

  for (const item of updates) {
    const update = item?.update;
    const key = item?.key;
    if (!key?.id || !update) continue;

    const isRevoked =
      update.message === null ||
      update.messageStubType === 1 ||
      update.messageStubType === 7;

    if (!isRevoked) continue;

    const cached = messageCache.get(key.id);
    if (!cached) continue;
    if (isChatBlocked(cached.from)) {
      messageCache.delete(key.id);
      continue;
    }

    const targetJid = botSettings.viewOnceSelf
      ? getLinkedTargetJid(sock) || cached.from
      : cached.from;

    const who = cached.sender.split("@")[0];
    const chatLabel = cached.from.endsWith("@g.us") ? `Chat: ${cached.from}` : "Private Chat";

    try {
      if (cached.imageBuffer) {
        await sock.sendMessage(targetJid, {
          image: cached.imageBuffer,
          caption: [
            `🛡️ *Anti-Delete Photo Recovered*`,
            `From: @${who}`,
            `${chatLabel}`,
            cached.caption ? `Caption: ${cached.caption}` : ""
          ]
            .filter(Boolean)
            .join("\n"),
          mentions: [cached.sender]
        });
      } else if (cached.text) {
        await sock.sendMessage(targetJid, {
          text: [
            `🛡️ *Anti-Delete Message Recovered*`,
            `From: @${who}`,
            `${chatLabel}`,
            `Message: ${cached.text}`
          ].join("\n"),
          mentions: [cached.sender]
        });
      }
    } catch (err) {
      console.error("[ANTI_DELETE ERROR]:", err.message);
    } finally {
      messageCache.delete(key.id);
    }
  }
}

async function handleViewOnceAutoForward(sock, msg, from) {
  if (!botSettings.viewOnce) return;
  if (isChatBlocked(from)) return;

  const imgMsg = findViewOnceImageMessage(msg.message);
  if (!imgMsg) return;

  try {
    const stream = await downloadContentFromMessage(imgMsg, "image");
    const buffer = await streamToBuffer(stream);
    const captionText = imgMsg.caption ? `\nCaption: ${imgMsg.caption}` : "";
    const senderJid = msg.key.participant || from;
    const destJid = botSettings.viewOnceSelf
      ? getLinkedTargetJid(sock) || from
      : from;

    await sock.sendMessage(
      destJid,
      {
        image: buffer,
        caption: `🔓 *View Once Photo*\nFrom: @${senderJid.split("@")[0]}${captionText}`,
        mentions: [senderJid]
      },
      { quoted: destJid === from ? msg : undefined }
    );
  } catch (err) {
    console.error("[VIEW_ONCE ERROR]:", err.message);
  }
}

async function handleManualVvCommand(sock, msg, from) {
  const ctx = getContextInfo(msg);
  const quoted = ctx?.quotedMessage;
  const imgMsg =
    (quoted && (findViewOnceImageMessage(quoted) || findImageMessage(quoted))) ||
    findViewOnceImageMessage(msg.message);

  if (!imgMsg) {
    await sock.sendMessage(
      from,
      { text: `Reply to a View-Once photo with \`${config.prefix}vv\`.` },
      { quoted: msg }
    );
    return;
  }

  try {
    const stream = await downloadContentFromMessage(imgMsg, "image");
    const buffer = await streamToBuffer(stream);
    const captionText = imgMsg.caption ? `\nCaption: ${imgMsg.caption}` : "";
    await sock.sendMessage(
      from,
      {
        image: buffer,
        caption: `🔓 *Unlocked View-Once Photo*${captionText}`
      },
      { quoted: msg }
    );
  } catch (err) {
    await sock.sendMessage(from, { text: `❌ Failed to unlock photo: ${err.message}` }, { quoted: msg });
  }
}

async function handleSaveCommand(sock, msg, from) {
  const ctx = getContextInfo(msg);
  const quotedStanzaId = ctx?.stanzaId || "";
  const quotedRemoteJid = ctx?.remoteJid || "";
  const quotedParticipant = ctx?.participant || "";

  const isStatusReply =
    quotedRemoteJid === "status@broadcast" ||
    Boolean(quotedStanzaId && statusMediaCache.has(quotedStanzaId));

  if (isStatusReply) {
    const cachedStatus = quotedStanzaId ? statusMediaCache.get(quotedStanzaId) : null;
    const posterChatJid =
      toUserJid(cachedStatus?.senderJid) ||
      toUserJid(quotedParticipant) ||
      (from !== "status@broadcast" ? from : null);

    if (!posterChatJid) {
      await sock.sendMessage(
        from,
        { text: "⚠️ Status poster chat eka hoyaganna bauna." },
        { quoted: msg }
      );
      return;
    }

    try {
      if (cachedStatus?.type === "image" && cachedStatus.buffer) {
        const fileName = `status_${Date.now()}.jpg`;
        fs.writeFileSync(path.join(SAVED_PHOTO_DIR, fileName), cachedStatus.buffer);
        await sock.sendMessage(posterChatJid, {
          image: cachedStatus.buffer,
          caption: cachedStatus.caption
            ? `✨ *Status Saved*\n\n${cachedStatus.caption}`
            : "✨ *Status Saved*"
        });
        return;
      }

      if (cachedStatus?.type === "video" && cachedStatus.buffer) {
        const fileName = `status_${Date.now()}.mp4`;
        fs.writeFileSync(path.join(SAVED_VIDEO_DIR, fileName), cachedStatus.buffer);
        await sock.sendMessage(posterChatJid, {
          video: cachedStatus.buffer,
          caption: cachedStatus.caption
            ? `✨ *Status Saved*\n\n${cachedStatus.caption}`
            : "✨ *Status Saved*"
        });
        return;
      }

      if (ctx?.quotedMessage) {
        const qImg = findImageMessage(ctx.quotedMessage);
        const qVid = findVideoMessage(ctx.quotedMessage);

        if (qImg) {
          const stream = await downloadContentFromMessage(qImg, "image");
          const buffer = await streamToBuffer(stream);
          const fileName = `status_${Date.now()}.jpg`;
          fs.writeFileSync(path.join(SAVED_PHOTO_DIR, fileName), buffer);
          await sock.sendMessage(posterChatJid, {
            image: buffer,
            caption: qImg.caption ? `✨ *Status Saved*\n\n${qImg.caption}` : "✨ *Status Saved*"
          });
          return;
        }

        if (qVid) {
          const stream = await downloadContentFromMessage(qVid, "video");
          const buffer = await streamToBuffer(stream);
          const fileName = `status_${Date.now()}.mp4`;
          fs.writeFileSync(path.join(SAVED_VIDEO_DIR, fileName), buffer);
          await sock.sendMessage(posterChatJid, {
            video: buffer,
            caption: qVid.caption ? `✨ *Status Saved*\n\n${qVid.caption}` : "✨ *Status Saved*"
          });
          return;
        }
      }

      await sock.sendMessage(posterChatJid, {
        text: "⚠️ Status media eka cache wela thibune na — status eka open karala aye `sv` gahanna."
      });
    } catch (err) {
      console.error("[STATUS_SAVE ERROR]:", err.message);
      await sock.sendMessage(posterChatJid, {
        text: `❌ Status save karanna bauna: ${err.message}`
      });
    }
    return;
  }

  const targetImg = getQuotedImageMessage(msg) || findImageMessage(msg.message);
  if (!targetImg) {
    await sock.sendMessage(
      from,
      { text: `Reply to a status or photo with \`sv\` / \`${config.prefix}sv\`.` },
      { quoted: msg }
    );
    return;
  }

  try {
    const stream = await downloadContentFromMessage(targetImg, "image");
    const buffer = await streamToBuffer(stream);
    const fileName = `smoki_${Date.now()}.jpg`;
    const fullPath = path.join(SAVED_PHOTO_DIR, fileName);
    fs.writeFileSync(fullPath, buffer);

    await sock.sendMessage(
      from,
      {
        image: buffer,
        caption: `💾 *Photo Saved!*\nFile: \`${fileName}\`\nFolder: \`./saved_photos\``
      },
      { quoted: msg }
    );
  } catch (err) {
    console.error("[SAVE ERROR]:", err.message);
    await sock.sendMessage(from, { text: `❌ Failed to save photo: ${err.message}` }, { quoted: msg });
  }
}

function detectLanguageStyle(text) {
  if (/[\u0D80-\u0DFF]/.test(text)) {
    return "sinhala";
  }

  const lower = text.toLowerCase().trim();
  const singlishMarkers = [
    "kohomada", "mokada", "monawada", "monavada", "ai", "ay", "ane", "ban", "machan",
    "mcn", "ekak", "eka", "meka", "oya", "oyata", "mama", "mage", "mata", "neda", "ne",
    "dan", "heta", "ada", "innawa", "innava", "karanna", "karamu", "denna", "ganna",
    "balanna", "puluwan", "puluwanda", "ba", "baha", "hodai", "hondai", "kanna", "bonna",
    "ennam", "yannam", "thiyenawa", "thiyenava", "naha", "na", "kawda", "koheda", "katha",
    "aa", "ah", "pky", "ado", "bn", "ela", "hari", "ow", "naa", "mokakda", "kamak na", "sududa"
  ];

  const words = lower.split(/[^a-z]+/).filter(Boolean);
  if (words.some((w) => singlishMarkers.includes(w))) {
    return "singlish";
  }

  const englishMarkers = [
    "hi", "hello", "hey", "ok", "okay", "yes", "no", "thanks", "thank",
    "what", "why", "how", "who", "where", "are", "you", "u", "crazy", "good", "morning", "night"
  ];
  if (words.some((w) => englishMarkers.includes(w))) {
    return "english";
  }

  return "singlish";
}

function pushHistory(jid, role, text) {
  const prev = chatHistory.get(jid) || [];
  prev.push({ role, text });
  if (prev.length > 8) {
    prev.splice(0, prev.length - 8);
  }
  chatHistory.set(jid, prev);
}

async function callGeminiCustom(promptText, customSystemInstruction = null) {
  const apiKey = (config.geminiApiKey || "").trim();
  if (!apiKey) {
    return "⚠️ AI walata `config.js` eke `geminiApiKey` ekak danna one.";
  }

  const modelsToTry = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const payload = {
        contents: [{ role: "user", parts: [{ text: promptText }] }]
      };
      if (customSystemInstruction) {
        payload.systemInstruction = { parts: [{ text: customSystemInstruction }] };
      }

      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify(payload)
      });

      if (res.ok) {
        const data = await res.json();
        const out = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (out) return out;
      } else {
        const errText = await res.text();
        console.error(`[AI_API ${model} ${res.status}]:`, errText.slice(0, 200));
      }
    } catch (err) {
      console.error(`[AI_API ${model} ERROR]:`, err.message);
    }
  }

  return "AI response ganna podi awulak una — tikakin aye try karanna.";
}

async function generateAiReply(jid, userText) {
  const apiKey = (config.geminiApiKey || "").trim();
  if (!apiKey) {
    return "⚠️ AI reply walata `config.js` eke `geminiApiKey` ekak danna one.";
  }

  const style = detectLanguageStyle(userText);
  const langInstruction =
    style === "sinhala"
      ? "Write the reply strictly in natural Sinhala script matching the user's message."
      : style === "singlish"
      ? "Write the reply strictly in natural Singlish (Sinhala written in Latin letters, like everyday WhatsApp chat in Sri Lanka) matching the user's message."
      : "Write the reply in natural English matching the user's message.";

  const history = chatHistory.get(jid) || [];
  const contents = history.map((item) => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.text }]
  }));

  contents.push({
    role: "user",
    parts: [{ text: userText }]
  });

  const systemInstruction = [
    `You are ${config.botName}, a WhatsApp assistant owned by ${config.ownerName}.`,
    langInstruction,
    `Respond directly and naturally to the user's latest message using the conversation history if relevant.`,
    `Keep replies concise (1-2 sentences) and natural for WhatsApp chat.`
  ].join(" ");

  const modelsToTry = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }]
          },
          contents
        })
      });

      if (res.ok) {
        const data = await res.json();
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (reply) {
          pushHistory(jid, "user", userText);
          pushHistory(jid, "assistant", reply);
          return reply;
        }
      } else {
        const errText = await res.text();
        console.error(`[AI_API ${model} ${res.status}]:`, errText.slice(0, 200));
      }
    } catch (err) {
      console.error(`[AI_API ${model} ERROR]:`, err.message);
    }
  }

  return "AI reply ganna podi awulak una — tikakin aye try karanna.";
}

function shouldTriggerGroupAi(sock, msg, body) {
  if (!botSettings.aiGroups) return false;
  const botNum = normalizeUserId(sock?.user?.id || "");
  const botLidNum = normalizeUserId(sock?.user?.lid || "");
  const mentions =
    msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ||
    msg.message?.imageMessage?.contextInfo?.mentionedJid ||
    [];

  const mentionedBot = mentions.some((jid) => {
    const n = normalizeUserId(jid);
    return n && (n === botNum || n === botLidNum);
  });

  const quotedSenderNum = normalizeUserId(
    msg.message?.extendedTextMessage?.contextInfo?.participant || ""
  );
  const repliedToBot =
    Boolean(quotedSenderNum) &&
    (quotedSenderNum === botNum || quotedSenderNum === botLidNum);

  const calledByName = body.toLowerCase().includes(config.botName.toLowerCase());

  return mentionedBot || repliedToBot || calledByName;
}

function containsLink(text = "") {
  return /(https?:\/\/\S+|www\.\S+|chat\.whatsapp\.com\/\S+|t\.me\/\S+)/i.test(text);
}

function formatSettingsMenu(prefix, s) {
  const onOff = (v) => (v ? "ON ✅" : "OFF ❌");
  return [
    `╭─〔 ⚙️ *${config.botName.toUpperCase()} SETTINGS* 〕`,
    `│`,
    `│ 1. *online* (Always Online): ${onOff(Boolean(s.alwaysOnline))}`,
    `│ 2. *viewonce* (View Once Save): ${onOff(Boolean(s.viewOnce))}`,
    `│ 3. *voself* (View Once to Self): ${onOff(Boolean(s.viewOnceSelf))}`,
    `│ 4. *statusseen* (Auto Status Seen): ${onOff(Boolean(s.autoStatusSeen))}`,
    `│ 5. *autoread* (Auto Read): ${onOff(Boolean(s.autoRead))}`,
    `│ 6. *typing* (AI Typing): ${onOff(Boolean(s.typingIndicator))}`,
    `│ 7. *aireply* (AI DM Reply): ${onOff(Boolean(s.aiReply))}`,
    `│ 8. *aigroups* (AI Group Reply): ${onOff(Boolean(s.aiGroups))}`,
    `│ 9. *antidelete* (Anti-Delete): ${onOff(Boolean(s.antiDelete))}`,
    `│ 10. *antilink* (Group Anti-Link): ${onOff(Boolean(s.antiLink))}`,
    `│ 11. *welcome* (Group Welcome): ${onOff(Boolean(s.welcomeMsg))}`,
    `│ 12. *public* (Public Menu View): ${onOff(Boolean(s.publicMode))}`,
    `│`,
    `╰────────────────────────`,
    `Use: \`${prefix}set <name> <on|off>\``
  ].join("\n");
}

function resolveSettingKey(rawKey) {
  const cleaned = (rawKey || "").toLowerCase().replace(/[^a-z]/g, "");
  const map = {
    online: "alwaysOnline",
    alwaysonline: "alwaysOnline",
    viewonce: "viewOnce",
    vo: "viewOnce",
    voself: "viewOnceSelf",
    viewonceself: "viewOnceSelf",
    statusseen: "autoStatusSeen",
    status: "autoStatusSeen",
    autostatusseen: "autoStatusSeen",
    autoread: "autoRead",
    read: "autoRead",
    typing: "typingIndicator",
    typingindicator: "typingIndicator",
    aireply: "aiReply",
    ai: "aiReply",
    autoreply: "aiReply",
    aigroups: "aiGroups",
    aigroup: "aiGroups",
    antidelete: "antiDelete",
    ad: "antiDelete",
    antilink: "antiLink",
    al: "antiLink",
    welcome: "welcomeMsg",
    welcomemsg: "welcomeMsg",
    public: "publicMode",
    publicmode: "publicMode",
    private: "publicMode"
  };
  return map[cleaned] || null;
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("./auth_session");
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    auth: state,
    printQRInTerminal: false,
    browser: ["Ubuntu", "Chrome", "20.0.04"]
  });

  sock.ev.on("creds.update", saveCreds);

  if (config.usePairingCode && !sock.authState.creds.registered) {
    let num = (config.phoneNumber || "").replace(/[^0-9]/g, "");
    if (!num) {
      num = (await question("Enter WhatsApp number (e.g. 947XXXXXXXX): ")).replace(/[^0-9]/g, "");
    }
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(num);
        console.log(`\nPAIRING CODE (${config.botName}): ${code}\n`);
      } catch (err) {
        console.error("Pairing code error:", err.message);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log(`✅ ${config.botName} connected to WhatsApp!`);
      startAlwaysOnline(sock);
    }

    if (connection === "close") {
      if (onlineInterval) {
        clearInterval(onlineInterval);
        onlineInterval = null;
      }
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`Connection closed (${statusCode}). Reconnecting: ${shouldReconnect}`);
      if (shouldReconnect) {
        startBot();
      } else {
        console.log("Logged out. Delete ./auth_session folder to link again.");
      }
    }
  });

  sock.ev.on("messages.update", async (updates) => {
    await handleAntiDelete(sock, updates);
  });

  sock.ev.on("group-participants.update", async ({ id, participants, action }) => {
    if (!botSettings.welcomeMsg || action !== "add" || !participants?.length) return;
    if (isChatBlocked(id)) return;
    try {
      const mentionsText = participants.map((jid) => `@${jid.split("@")[0]}`).join(", ");
      await sock.sendMessage(id, {
        text: `👋 Welcome ${mentionsText} to the group! I'm *${config.botName}*.`,
        mentions: participants
      });
    } catch (err) {
      console.error("[WELCOME ERROR]:", err.message);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    const msg = messages?.[0];
    if (!msg?.message) return;

    const from = msg.key.remoteJid;

    if (from === "status@broadcast") {
      await cacheStatusMessage(msg);
      if (botSettings.autoStatusSeen && msg.key) {
        try {
          await sock.readMessages([msg.key]);
          const statusEmojis = ["❤️", "🔥", "😍", "✨", "👏", "💯", "😂", "🤩", "🫶", "😎"];
          const pickedEmoji = statusEmojis[Math.floor(Math.random() * statusEmojis.length)];
          const statusSender = toUserJid(msg?.key?.participant || msg?.participant || "") || msg?.key?.participant || msg?.participant;
          const selfJid = getLinkedTargetJid(sock);
          const jidList = [statusSender, selfJid].filter(Boolean);
          await sock.sendMessage(
            "status@broadcast",
            {
              react: {
                text: pickedEmoji,
                key: msg.key
              }
            },
            jidList.length ? { statusJidList: jidList } : undefined
          );
        } catch (err) {
          console.error("[STATUS_SEEN_REACT ERROR]:", err.message);
        }
      }
      return;
    }

    const blocked = isChatBlocked(from);

    if (!blocked && botSettings.autoRead && !msg.key.fromMe && msg.key) {
      try {
        await sock.readMessages([msg.key]);
      } catch {}
    }

    await cacheIncomingMessage(msg, from);
    await handleViewOnceAutoForward(sock, msg, from);

    const body = extractText(msg.message).trim();
    const lowerBody = body.toLowerCase();
    const isLinked = isLinkedAccountUser(sock, msg);

    const isPlainCommandTrigger =
      isLinked &&
      (lowerBody === "menu" ||
        lowerBody === "save" ||
        lowerBody === "sv" ||
        lowerBody === "blockchat" ||
        lowerBody.startsWith("blockchat ") ||
        lowerBody === "bc" ||
        lowerBody.startsWith("bc ") ||
        lowerBody === "unblockchat" ||
        lowerBody.startsWith("unblockchat ") ||
        lowerBody === "ubc" ||
        lowerBody.startsWith("ubc "));

    const isPublicMenuRequest =
      !blocked &&
      !isLinked &&
      botSettings.publicMode &&
      (lowerBody === "menu" || lowerBody === `${config.prefix}menu`);

    if (isPublicMenuRequest) {
      try {
        await sendStyledMenu(sock, from, msg);
      } catch (err) {
        console.error("[PUBLIC_MENU ERROR]:", err.message);
      }
      return;
    }

    if (body.startsWith(config.prefix) || isPlainCommandTrigger) {
      if (!isLinked) {
        return;
      }

      const rawCmdText = body.startsWith(config.prefix)
        ? body.slice(config.prefix.length).trim()
        : body.trim();
      const args = rawCmdText.split(/\s+/);
      const command = (args.shift() || "").toLowerCase();

      try {
        if (command === "ping") {
          await sock.sendMessage(from, { text: `Pong! *${config.botName}* is online.` }, { quoted: msg });
        } else if (command === "alive") {
          const aliveText = buildPrettyAlive(config.prefix, formatUptime(Date.now() - startTime));
          await sock.sendMessage(from, { text: aliveText }, { quoted: msg });
        } else if (command === "menu" || command === "help") {
          await sendStyledMenu(sock, from, msg);
        } else if (command === "say") {
          const textToSay = args.join(" ");
          if (!textToSay) {
            await sock.sendMessage(from, { text: `Usage: ${config.prefix}say hello` }, { quoted: msg });
            return;
          }
          await sock.sendMessage(from, { text: textToSay }, { quoted: msg });
        } else if (command === "save" || command === "sv") {
          await handleSaveCommand(sock, msg, from);
        } else if (command === "sticker" || command === "s") {
          await handlePhotoToSticker(sock, msg, from);
        } else if (command === "toimg" || command === "photo" || command === "toimage") {
          await handleStickerToPhoto(sock, msg, from);
        } else if (command === "vv") {
          await handleManualVvCommand(sock, msg, from);
        } else if (command === "ai" || command === "ask") {
          const prompt = args.join(" ") || getQuotedText(msg);
          if (!prompt) {
            await sock.sendMessage(from, { text: `Usage: \`${config.prefix}ai <question>\`` }, { quoted: msg });
            return;
          }
          if (botSettings.typingIndicator) await sock.sendPresenceUpdate("composing", from);
          const ans = await generateAiReply(from, prompt);
          await sock.sendMessage(from, { text: ans }, { quoted: msg });
          if (botSettings.typingIndicator) await sock.sendPresenceUpdate("paused", from);
        } else if (command === "clear" || command === "resetai") {
          chatHistory.delete(from);
          await sock.sendMessage(from, { text: `🧹 AI conversation memory cleared for this chat.` }, { quoted: msg });
        } else if (command === "tr" || command === "translate") {
          const targetLang = (args[0] || "sinhala").trim();
          const sourceText = args.slice(1).join(" ").trim() || getQuotedText(msg);
          if (!sourceText) {
            await sock.sendMessage(
              from,
              { text: `Usage: \`${config.prefix}tr sinhala <text>\` (or reply to a message)` },
              { quoted: msg }
            );
            return;
          }
          if (botSettings.typingIndicator) await sock.sendPresenceUpdate("composing", from);
          const translated = await callGeminiCustom(
            sourceText,
            `Translate the following text accurately into ${targetLang}. Return only the translated text.`
          );
          await sock.sendMessage(from, { text: translated }, { quoted: msg });
          if (botSettings.typingIndicator) await sock.sendPresenceUpdate("paused", from);
        } else if (command === "sum" || command === "summarize") {
          const sourceText = args.join(" ").trim() || getQuotedText(msg);
          if (!sourceText) {
            await sock.sendMessage(
              from,
              { text: `Reply to a message or type text with \`${config.prefix}sum\`.` },
              { quoted: msg }
            );
            return;
          }
          if (botSettings.typingIndicator) await sock.sendPresenceUpdate("composing", from);
          const summary = await callGeminiCustom(
            sourceText,
            `Summarize the following text concisely in the same language style as the input.`
          );
          await sock.sendMessage(from, { text: `📝 *Summary*\n\n${summary}` }, { quoted: msg });
          if (botSettings.typingIndicator) await sock.sendPresenceUpdate("paused", from);
        } else if (command === "dp" || command === "getpp") {
          const ctx = getContextInfo(msg);
          const mentioned = ctx?.mentionedJid?.[0];
          const quotedSender = ctx?.participant;
          const targetJid = mentioned || quotedSender || from;
          try {
            const ppUrl = await sock.profilePictureUrl(targetJid, "image");
            await sock.sendMessage(
              from,
              {
                image: { url: ppUrl },
                caption: `🖼️ *Profile Picture*\nTarget: \`${targetJid}\``
              },
              { quoted: msg }
            );
          } catch {
            await sock.sendMessage(from, { text: `⚠️ Profile picture not available or private.` }, { quoted: msg });
          }
        } else if (command === "del" || command === "delete") {
          const ctx = getContextInfo(msg);
          if (!ctx?.stanzaId) {
            await sock.sendMessage(from, { text: `Reply to a message with \`${config.prefix}del\`.` }, { quoted: msg });
            return;
          }
          const delKey = {
            remoteJid: from,
            fromMe: ctx.participant ? normalizeUserId(ctx.participant) === normalizeUserId(sock?.user?.id || "") : true,
            id: ctx.stanzaId,
            ...(ctx.participant ? { participant: ctx.participant } : {})
          };
          await sock.sendMessage(from, { delete: delKey });
        } else if (command === "jid") {
          const ctx = getContextInfo(msg);
          const quotedUser = ctx?.participant;
          const lines = [`💬 *Chat JID:* \`${from}\``];
          if (quotedUser) lines.push(`👤 *Replied User:* \`${quotedUser}\``);
          await sock.sendMessage(from, { text: lines.join("\n") }, { quoted: msg });
        } else if (command === "restart") {
          await sock.sendMessage(from, { text: `🔄 Restarting *${config.botName}*...` }, { quoted: msg });
          setTimeout(() => process.exit(0), 600);
        } else if (command === "tagall") {
          if (!from.endsWith("@g.us")) {
            await sock.sendMessage(from, { text: `This command only works in groups.` }, { quoted: msg });
            return;
          }
          const metadata = await sock.groupMetadata(from);
          const participants = metadata.participants.map((p) => p.id);
          const note = args.join(" ") || "Attention everyone!";
          const mentionsList = participants.map((jid) => `• @${jid.split("@")[0]}`).join("\n");
          await sock.sendMessage(
            from,
            {
              text: `📣 *${note}*\n\n${mentionsList}`,
              mentions: participants
            },
            { quoted: msg }
          );
        } else if (command === "blockchat" || command === "bc") {
          const targetJid = normalizeChatJid(args[0], from);
          if (targetJid && !isChatBlocked(targetJid)) {
            blockedChats = saveBlockedChats([...blockedChats, targetJid]);
          }
        } else if (command === "unblockchat" || command === "ubc") {
          const targetJid = normalizeChatJid(args[0], from);
          if (targetJid) {
            const targetNum = normalizeUserId(targetJid);
            blockedChats = saveBlockedChats(
              blockedChats.filter((b) => b !== targetJid && (!targetNum || normalizeUserId(b) !== targetNum))
            );
          }
        } else if (command === "blocked" || command === "blocklist") {
          if (!blockedChats.length) {
            await sock.sendMessage(from, { text: `✅ No chats are currently blocked.` }, { quoted: msg });
            return;
          }
          const lines = blockedChats.map((jid, i) => `${i + 1}. \`${jid}\``).join("\n");
          await sock.sendMessage(from, { text: `🚫 *Blocked Chats (${blockedChats.length})*\n\n${lines}` }, { quoted: msg });
        } else if (command === "settings" || command === "setting") {
          await sock.sendMessage(from, { text: formatSettingsMenu(config.prefix, botSettings) }, { quoted: msg });
        } else if (command === "set") {
          const targetKey = resolveSettingKey(args[0]);
          const valArg = (args[1] || "").toLowerCase();

          if (!targetKey || !["on", "off"].includes(valArg)) {
            await sock.sendMessage(
              from,
              { text: formatSettingsMenu(config.prefix, botSettings) },
              { quoted: msg }
            );
            return;
          }

          let boolVal = valArg === "on";
          if ((args[0] || "").toLowerCase() === "private") {
            boolVal = !boolVal;
          }

          botSettings = saveSettings({ ...botSettings, [targetKey]: boolVal });

          if (targetKey === "alwaysOnline") {
            if (boolVal) {
              startAlwaysOnline(sock);
            } else if (onlineInterval) {
              clearInterval(onlineInterval);
              onlineInterval = null;
            }
          }

          await sock.sendMessage(
            from,
            {
              text: `✅ Updated *${args[0]}* -> *${valArg.toUpperCase()}*\n\n` + formatSettingsMenu(config.prefix, botSettings)
            },
            { quoted: msg }
          );
        }
      } catch (err) {
        console.error("[CMD ERROR]:", err);
        await sock.sendMessage(from, { text: `❌ Command error: ${err.message}` }, { quoted: msg }).catch(() => {});
      }
      return;
    }

    if (blocked) {
      return;
    }

    if (
      botSettings.antiLink &&
      from.endsWith("@g.us") &&
      !isLinkedAccountUser(sock, msg) &&
      containsLink(body)
    ) {
      const senderJid = msg.key.participant || from;
      try {
        await sock.sendMessage(
          from,
          {
            text: `⚠️ @${senderJid.split("@")[0]} links are not allowed here!`,
            mentions: [senderJid]
          },
          { quoted: msg }
        );
      } catch {}
      return;
    }

    const isGroup = from.endsWith("@g.us");
    const shouldReplyInDm = !isGroup && botSettings.aiReply;
    const shouldReplyInGroup = isGroup && shouldTriggerGroupAi(sock, msg, body);

    if (!msg.key.fromMe && body && (shouldReplyInDm || shouldReplyInGroup)) {
      try {
        if (botSettings.typingIndicator) {
          await sock.sendPresenceUpdate("composing", from);
        }
        const aiText = await generateAiReply(from, body);
        await sock.sendMessage(from, { text: aiText }, { quoted: msg });
        if (botSettings.typingIndicator) {
          await sock.sendPresenceUpdate("paused", from);
        }
      } catch (err) {
        console.error("[AI_REPLY ERROR]:", err.message);
      }
    }
  });
}

startBot();
