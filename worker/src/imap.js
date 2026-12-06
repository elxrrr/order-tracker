/* Pure JS IMAPS (port 993 via cloudflare:sockets) + lightweight MIME parser for Workers Free. */

import { connect } from "cloudflare:sockets";

export const GMAIL_SUBJECT_RAW_QUERY =
  '(subject:(order OR shipped OR dispatched OR delivery OR tracking OR parcel OR delivered OR shipment OR arriving OR "on its way" OR "on the way" OR "out for delivery" OR "ready to collect" OR "ready for collection" OR "ready for pickup" OR "we got your" OR "kit has been registered" OR "kit registered" OR "your receipt") OR from:vinted) -category:promotions -category:social -from:me';

export const ICLOUD_SUBJECT_FILTER_RE =
  /\b(order|shipped|dispatched|delivery|tracking|parcel|delivered|shipment|arriving|package|on its way|on the way|out for delivery|ready to collect|ready for collection|ready for pickup|we['’]?ve got your|we['’]?re expecting|kit\s+(?:has been\s+)?registered|your receipt|vinted)\b/i;

const MAX_BODY_FETCH_BYTES = 262144;

export function quoteImap(val) {
  return '"' + String(val ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function xgmIdToHex(rawIntStr) {
  return BigInt(String(rawIntStr).trim()).toString(16).padStart(16, "0");
}

export function parseInternaldateMs(metaLine) {
  const m = String(metaLine || "").match(/INTERNALDATE\s+"([^"]+)"/i);
  if (!m) return "";
  const ms = Date.parse(m[1].trim());
  return Number.isFinite(ms) ? String(ms) : "";
}

function safeTextDecoder(charset) {
  const norm = String(charset || "utf-8")
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, "");
  try {
    return new TextDecoder(norm || "utf-8", { fatal: false });
  } catch {
    return new TextDecoder("utf-8", { fatal: false });
  }
}

export function decodeBase64ToBytes(b64Str) {
  const cleaned = String(b64Str || "").replace(/\s+/g, "");
  if (!cleaned) return new Uint8Array(0);
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

export function decodeQuotedPrintableToBytes(input, { underscoreAsSpace = false } = {}) {
  const normalized = String(input || "").replace(/\r?\n/g, "\n").replace(/=\n/g, "");
  const out = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "=" && i + 2 < normalized.length) {
      const hex = normalized.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    if (underscoreAsSpace && ch === "_") {
      out.push(32);
      continue;
    }
    out.push(normalized.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(out);
}

export function decodeMimeHeader(value) {
  const raw = String(value || "").replace(/\r?\n[ \t]+/g, " ");
  if (!raw) return "";
  const collapsed = raw.replace(/\?=\s+=\?/g, "?==?");
  return collapsed.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, enc, data) => {
    try {
      const bytes =
        enc.toUpperCase() === "B"
          ? decodeBase64ToBytes(data)
          : decodeQuotedPrintableToBytes(data, { underscoreAsSpace: true });
      return safeTextDecoder(charset).decode(bytes);
    } catch {
      return data;
    }
  });
}

function bytesToLatin1(bytes) {
  const chunkSize = 16384;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    out += String.fromCharCode.apply(null, sub);
  }
  return out;
}

function parseHeadersBlock(headerStr) {
  const unfolded = headerStr.replace(/\r?\n[ \t]+/g, " ");
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!(name in headers)) {
      headers[name] = val;
    }
  }
  return headers;
}

function extractHeaderParam(headerVal, paramName) {
  const re = new RegExp(`(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^;\\s]+))`, "i");
  const m = String(headerVal || "").match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}

function splitHeaderAndBody(rawStr) {
  let idx = rawStr.indexOf("\r\n\r\n");
  let sepLen = 4;
  const lfIdx = rawStr.indexOf("\n\n");
  if (idx === -1 || (lfIdx !== -1 && lfIdx < idx)) {
    idx = lfIdx;
    sepLen = 2;
  }
  if (idx === -1) return { headerStr: rawStr, bodyStr: "" };
  return {
    headerStr: rawStr.slice(0, idx),
    bodyStr: rawStr.slice(idx + sepLen),
  };
}

function decodeMimePartBody(bodyBytes, encoding, charset) {
  const enc = String(encoding || "").trim().toLowerCase();
  let decodedBytes = bodyBytes;
  if (enc === "base64") {
    decodedBytes = decodeBase64ToBytes(bytesToLatin1(bodyBytes));
  } else if (enc === "quoted-printable") {
    decodedBytes = decodeQuotedPrintableToBytes(bytesToLatin1(bodyBytes));
  }
  return safeTextDecoder(charset).decode(decodedBytes);
}

export function parseRawEmail(rawInput) {
  const rawBytes =
    rawInput instanceof Uint8Array
      ? rawInput
      : new TextEncoder().encode(String(rawInput || ""));
  const latin1Decoder = new TextDecoder("iso-8859-1");
  const plainParts = [];
  const htmlParts = [];

  function walk(bytesSlice, depth) {
    if (depth > 5 || !bytesSlice || bytesSlice.length === 0) return;
    const rawStr = bytesToLatin1(bytesSlice);
    const { headerStr, bodyStr } = splitHeaderAndBody(rawStr);
    const headers = parseHeadersBlock(headerStr);
    const disp = (headers["content-disposition"] || "").toLowerCase();
    if (disp.startsWith("attachment")) return;

    const ctypeRaw = headers["content-type"] || "text/plain";
    const ctype = ctypeRaw.split(";")[0].trim().toLowerCase() || "text/plain";
    const charset = extractHeaderParam(ctypeRaw, "charset") || "utf-8";
    const encoding = headers["content-transfer-encoding"] || "";

    if (ctype.startsWith("multipart/")) {
      const boundary = extractHeaderParam(ctypeRaw, "boundary");
      if (!boundary) return;
      const marker = "--" + boundary;
      const bodyOffset = rawStr.length - bodyStr.length;
      const parts = bodyStr.split(marker);
      let cursor = bodyOffset;
      for (let i = 0; i < parts.length; i += 1) {
        const partStr = parts[i];
        const partByteStart = cursor;
        cursor += partStr.length + marker.length;
        if (i === 0 || partStr.startsWith("--")) continue;
        const trimmedStart = partStr.startsWith("\r\n") ? 2 : partStr.startsWith("\n") ? 1 : 0;
        const partBytes = bytesSlice.subarray(
          partByteStart + trimmedStart,
          partByteStart + partStr.length,
        );
        walk(partBytes, depth + 1);
      }
      return;
    }

    if (ctype !== "text/plain" && ctype !== "text/html") return;
    const bodyStart = rawStr.length - bodyStr.length;
    const bodyBytes = bytesSlice.subarray(bodyStart);
    const decoded = decodeMimePartBody(bodyBytes, encoding, charset);
    if (!decoded) return;
    if (ctype === "text/plain") plainParts.push(decoded);
    else htmlParts.push(decoded);
  }

  const topStr = latin1Decoder.decode(rawBytes.subarray(0, Math.min(rawBytes.length, 16384)));
  const topHeaders = parseHeadersBlock(splitHeaderAndBody(topStr).headerStr);
  walk(rawBytes, 0);

  return {
    from: decodeMimeHeader(topHeaders.from || ""),
    subject: decodeMimeHeader(topHeaders.subject || ""),
    date: topHeaders.date || "",
    messageId: (topHeaders["message-id"] || "").trim(),
    plainBody: plainParts.join("\n"),
    htmlBody: htmlParts.join("\n"),
  };
}

class ImapByteReader {
  constructor(readable) {
    this.reader = readable.getReader();
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
    this.decoder = new TextDecoder("utf-8", { fatal: false });
  }

  async fillMore() {
    const { value, done } = await this.reader.read();
    if (done || !value) {
      throw new Error("IMAP EOF before response completed");
    }
    if (value.length > 0) {
      this.chunks.push(value);
      this.totalBytes += value.length;
    }
  }

  takeBytes(n) {
    const out = new Uint8Array(n);
    let written = 0;
    while (written < n && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      const take = Math.min(avail, n - written);
      out.set(head.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  async readBytes(n) {
    while (this.totalBytes < n) {
      await this.fillMore();
    }
    return this.takeBytes(n);
  }

  findCrlfOffset() {
    let globalIdx = 0;
    let prevWasCr = false;
    for (let c = 0; c < this.chunks.length; c += 1) {
      const chunk = this.chunks[c];
      const start = c === 0 ? this.headOffset : 0;
      for (let i = start; i < chunk.length; i += 1) {
        const b = chunk[i];
        if (prevWasCr && b === 10) {
          return globalIdx - 1;
        }
        prevWasCr = b === 13;
        globalIdx += 1;
      }
    }
    return -1;
  }

  async readLine() {
    while (true) {
      const crlfPos = this.findCrlfOffset();
      if (crlfPos !== -1) {
        const lineBytes = this.takeBytes(crlfPos);
        this.takeBytes(2);
        return this.decoder.decode(lineBytes);
      }
      await this.fillMore();
    }
  }
}

function makeImapSession(socket) {
  const byteReader = new ImapByteReader(socket.readable);
  const writer = socket.writable.getWriter();
  const encoder = new TextEncoder();
  let tagSeq = 0;

  async function readGreeting() {
    return await byteReader.readLine();
  }

  async function sendCmd(cmd) {
    tagSeq += 1;
    const tag = "T" + String(tagSeq).padStart(4, "0");
    await writer.write(encoder.encode(tag + " " + cmd + "\r\n"));

    const records = [];
    let activeRecord = null;
    while (true) {
      const line = await byteReader.readLine();
      const litMatch = line.match(/\{(\d+)\}$/);
      if (litMatch) {
        const litLen = parseInt(litMatch[1], 10);
        const litBytes = await byteReader.readBytes(litLen);
        if (!activeRecord) {
          activeRecord = { line, literals: [litBytes] };
        } else {
          activeRecord.line += "\n" + line;
          activeRecord.literals.push(litBytes);
        }
        continue;
      }
      if (activeRecord) {
        activeRecord.line += " " + line;
        records.push(activeRecord);
        activeRecord = null;
        continue;
      }
      if (line.startsWith(tag + " ")) {
        return {
          ok: line.startsWith(tag + " OK"),
          statusLine: line,
          records,
        };
      }
      records.push({ line, literals: [] });
    }
  }

  return { readGreeting, sendCmd };
}

function formatImapDate(dateObj) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = String(dateObj.getUTCDate()).padStart(2, "0");
  const m = months[dateObj.getUTCMonth()];
  const y = dateObj.getUTCFullYear();
  return `${d}-${m}-${y}`;
}

function parseListMailboxes(records) {
  const boxes = [];
  for (const rec of records) {
    const line = rec.line || "";
    if (!line.startsWith("* LIST ")) continue;
    if (line.includes("\\Noselect")) continue;
    const m = line.match(/"([^"]+)"\s*$/) || line.match(/(\S+)\s*$/);
    if (!m) continue;
    const box = (m[1] || m[2] || "").trim();
    if (box) boxes.push({ box, line });
  }
  return boxes;
}

function pickGmailAllMail(records) {
  const entries = parseListMailboxes(records);
  for (const { box, line } of entries) {
    if (line.includes("\\All")) return box;
  }
  for (const { box } of entries) {
    if (box.toLowerCase() === "[gmail]/all mail") return box;
  }
  return "INBOX";
}

function pickIcloudMailboxes(records) {
  const entries = parseListMailboxes(records);
  const picked = [];
  const seen = new Set();
  for (const { box, line } of entries) {
    if (/(?:\\Junk|\\Trash|\\Sent|\\Drafts)/i.test(line)) continue;
    const low = box.toLowerCase();
    const isWanted =
      line.includes("\\Archive") ||
      low === "inbox" ||
      low === "archive" ||
      low === "archived";
    if (isWanted && !seen.has(low)) {
      seen.add(low);
      picked.push(box);
    }
  }
  if (picked.length === 0) return ["INBOX"];
  picked.sort((a, b) => (a.toLowerCase() === "inbox" ? -1 : b.toLowerCase() === "inbox" ? 1 : 0));
  return picked.slice(0, 2);
}

function extractSearchUids(records) {
  const uids = [];
  for (const rec of records) {
    if (rec.line && rec.line.startsWith("* SEARCH")) {
      const rest = rec.line.slice(8).trim();
      if (!rest) continue;
      for (const tok of rest.split(/\s+/)) {
        if (/^\d+$/.test(tok)) uids.push(tok);
      }
    }
  }
  return uids;
}

async function fetchGmailNewEmails({ session, email, lookbackDays, seenIdsSet, maxNew }) {
  const listRes = await session.sendCmd('LIST "" "*"');
  const allMail = pickGmailAllMail(listRes.records);
  let sel = await session.sendCmd("EXAMINE " + quoteImap(allMail));
  if (!sel.ok) {
    sel = await session.sendCmd('EXAMINE "INBOX"');
    if (!sel.ok) throw new Error(`Unable to open Gmail mailbox for ${email}`);
  }

  const rawQuery = `${GMAIL_SUBJECT_RAW_QUERY} newer_than:${Math.max(1, Math.trunc(lookbackDays))}d`;
  const srch = await session.sendCmd("UID SEARCH X-GM-RAW " + quoteImap(rawQuery));
  if (!srch.ok) throw new Error(`Gmail X-GM-RAW search failed: ${srch.statusLine}`);

  const uids = extractSearchUids(srch.records).reverse().slice(0, 120);
  if (uids.length === 0) {
    return { messages: [], skippedIds: [], remaining: 0, scannedCount: 0 };
  }

  const uidPairs = [];
  const metaFetch = await session.sendCmd(`UID FETCH ${uids.join(",")} (X-GM-MSGID X-GM-THRID)`);
  if (metaFetch.ok) {
    for (const rec of metaFetch.records) {
      const uidM = rec.line.match(/\bUID\s+(\d+)/i);
      const midM = rec.line.match(/\bX-GM-MSGID\s+(\d+)/i);
      const tidM = rec.line.match(/\bX-GM-THRID\s+(\d+)/i);
      if (!uidM || !midM) continue;
      const hexMsgId = xgmIdToHex(midM[1]);
      const hexThrId = tidM ? xgmIdToHex(tidM[1]) : hexMsgId;
      if (!seenIdsSet.has(hexMsgId)) {
        uidPairs.push({ uid: uidM[1], messageId: hexMsgId, threadId: hexThrId });
      }
    }
  }

  const toFetch = uidPairs.slice(0, maxNew);
  const remaining = Math.max(0, uidPairs.length - toFetch.length);
  const messages = [];

  if (toFetch.length > 0) {
    const batchUids = toFetch.map((p) => p.uid).join(",");
    const pairByUid = new Map(toFetch.map((p) => [p.uid, p]));
    const bodyRes = await session.sendCmd(
      `UID FETCH ${batchUids} (X-GM-MSGID X-GM-THRID INTERNALDATE BODY.PEEK[]<0.${MAX_BODY_FETCH_BYTES}>)`,
    );
    if (bodyRes.ok) {
      for (const rec of bodyRes.records) {
        if (!rec.literals || rec.literals.length === 0) continue;
        const uidM = rec.line.match(/\bUID\s+(\d+)/i);
        const midM = rec.line.match(/\bX-GM-MSGID\s+(\d+)/i);
        const tidM = rec.line.match(/\bX-GM-THRID\s+(\d+)/i);
        const fallbackPair = uidM ? pairByUid.get(uidM[1]) : null;
        const messageId = midM ? xgmIdToHex(midM[1]) : fallbackPair?.messageId;
        const threadId = tidM ? xgmIdToHex(tidM[1]) : fallbackPair?.threadId || messageId;
        if (!messageId) continue;

        const internalMs = parseInternaldateMs(rec.line);
        const parsedMime = parseRawEmail(rec.literals[0]);
        messages.push({
          account: email,
          messageId,
          threadId,
          from: parsedMime.from,
          subject: parsedMime.subject,
          date: parsedMime.date,
          internalMs,
          plainBody: parsedMime.plainBody,
          htmlBody: parsedMime.htmlBody,
        });
      }
    }
  }

  return {
    messages,
    skippedIds: [],
    remaining,
    scannedCount: uids.length,
  };
}

async function fetchIcloudNewEmails({ session, email, lookbackDays, seenIdsSet, maxNew }) {
  const listRes = await session.sendCmd('LIST "" "*"');
  const mailboxes = pickIcloudMailboxes(listRes.records);
  const sinceDate = new Date(Date.now() - Math.max(1, lookbackDays) * 86400000);
  const sinceStr = formatImapDate(sinceDate);

  const candidateFetches = [];
  const skippedIds = [];
  let scannedCount = 0;

  for (const mailbox of mailboxes) {
    const sel = await session.sendCmd("EXAMINE " + quoteImap(mailbox));
    if (!sel.ok) continue;

    const srch = await session.sendCmd(`UID SEARCH SINCE ${sinceStr}`);
    if (!srch.ok) continue;

    const uids = extractSearchUids(srch.records).reverse().slice(0, 100);
    const unseenUids = uids.filter((u) => !seenIdsSet.has(`${mailbox}:${u}`));
    scannedCount += uids.length;
    if (unseenUids.length === 0) continue;

    const hdrRes = await session.sendCmd(
      `UID FETCH ${unseenUids.join(",")} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])`,
    );
    if (!hdrRes.ok) continue;

    for (const rec of hdrRes.records) {
      if (!rec.literals || rec.literals.length === 0) continue;
      const uidM = rec.line.match(/\bUID\s+(\d+)/i);
      if (!uidM) continue;
      const uid = uidM[1];
      const cacheId = `${mailbox}:${uid}`;
      const hdrText = bytesToLatin1(rec.literals[0]);
      const headers = parseHeadersBlock(hdrText);
      const fromHdr = decodeMimeHeader(headers.from || "");
      const subj = decodeMimeHeader(headers.subject || "");
      if (ICLOUD_SUBJECT_FILTER_RE.test(subj) || /\bvinted\b/i.test(fromHdr)) {
        candidateFetches.push({ mailbox, uid, cacheId });
      } else {
        skippedIds.push(cacheId);
      }
    }
  }

  const toFetch = candidateFetches.slice(0, maxNew);
  const remaining = Math.max(0, candidateFetches.length - toFetch.length);
  const messages = [];

  const byMailbox = new Map();
  for (const item of toFetch) {
    if (!byMailbox.has(item.mailbox)) byMailbox.set(item.mailbox, []);
    byMailbox.get(item.mailbox).push(item);
  }

  for (const [mailbox, items] of byMailbox.entries()) {
    const sel = await session.sendCmd("EXAMINE " + quoteImap(mailbox));
    if (!sel.ok) continue;
    const uidList = items.map((it) => it.uid).join(",");
    const bodyRes = await session.sendCmd(
      `UID FETCH ${uidList} (INTERNALDATE BODY.PEEK[]<0.${MAX_BODY_FETCH_BYTES}>)`,
    );
    if (!bodyRes.ok) continue;

    for (const rec of bodyRes.records) {
      if (!rec.literals || rec.literals.length === 0) continue;
      const uidM = rec.line.match(/\bUID\s+(\d+)/i);
      if (!uidM) continue;
      const cacheId = `${mailbox}:${uidM[1]}`;
      const internalMs = parseInternaldateMs(rec.line);
      const parsedMime = parseRawEmail(rec.literals[0]);
      const dedupId = parsedMime.messageId || cacheId;
      messages.push({
        account: email,
        cacheKey: cacheId,
        messageId: dedupId,
        threadId: dedupId,
        from: parsedMime.from,
        subject: parsedMime.subject,
        date: parsedMime.date,
        internalMs,
        plainBody: parsedMime.plainBody,
        htmlBody: parsedMime.htmlBody,
      });
    }
  }

  return {
    messages,
    skippedIds,
    remaining,
    scannedCount,
  };
}

export async function fetchNewEmailsForAccount({
  email,
  host,
  port = 993,
  mode = "gmail",
  password,
  lookbackDays = 7,
  seenIdsSet = new Set(),
  maxNew = 5,
}) {
  if (!email || !host || !password) {
    throw new Error(`Missing IMAP configuration for ${email || "unknown account"}`);
  }

  const socket = connect({ hostname: host, port: Number(port || 993) }, { secureTransport: "on", allowHalfOpen: false });
  try {
    await socket.opened;
    const session = makeImapSession(socket);
    const greeting = await session.readGreeting();
    if (!greeting.startsWith("* OK")) {
      throw new Error(`Unexpected IMAP greeting from ${host}`);
    }

    const loginRes = await session.sendCmd("LOGIN " + quoteImap(email) + " " + quoteImap(password));
    if (!loginRes.ok) {
      throw new Error(`IMAP authentication failed for ${email}`);
    }

    const result =
      mode === "icloud"
        ? await fetchIcloudNewEmails({ session, email, lookbackDays, seenIdsSet, maxNew })
        : await fetchGmailNewEmails({ session, email, lookbackDays, seenIdsSet, maxNew });

    try {
      await session.sendCmd("LOGOUT");
    } catch {
      /* Ignore logout transport tail errors */
    }
    return result;
  } finally {
    try {
      await socket.close();
    } catch {
      /* Socket already closed */
    }
  }
}
