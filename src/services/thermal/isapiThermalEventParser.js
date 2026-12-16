/**
 * 熱成像測溫警報解析與雙圖 part 佇列。
 * 實機 YS-2TD1217：eventType=TMPA（預警）；部分機型另有 TMA。
 * 圖序：第一張熱成像、第二張可見光。
 */

const textOf = (xml, tagName) => {
  const match = String(xml || "").match(
    new RegExp(`<${tagName}>([^<]*)</${tagName}>`, "i"),
  );
  return match ? match[1].trim() : "";
};

const numberOrNull = (value) => {
  if (value == null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const intOrNull = (value) => {
  const n = numberOrNull(value);
  return n == null ? null : Math.trunc(n);
};

const pick = (obj, names) => {
  if (!obj || typeof obj !== "object") return "";
  const entries = Object.entries(obj);
  for (const name of names) {
    const found = entries.find(([key]) => key.toLowerCase() === name.toLowerCase());
    if (found && found[1] != null && typeof found[1] !== "object") {
      return String(found[1]).trim();
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") {
      const nested = pick(value, names);
      if (nested) return nested;
    }
  }
  return "";
};

const fromJson = (raw) => {
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const eventType = pick(obj, ["eventType"]);
  if (!eventType) return null;
  return {
    eventType,
    eventState: pick(obj, ["eventState"]),
    dateTime: pick(obj, ["dateTime"]),
    channelId: intOrNull(pick(obj, ["channelID", "channelId"])),
    channelName: pick(obj, ["channelName"]),
    regionId: intOrNull(pick(obj, ["regionID", "regionId"])),
    currTemperature: numberOrNull(pick(obj, ["currTemperature"])),
    ruleTemperature: numberOrNull(pick(obj, ["ruleTemperature"])),
    ruleType: pick(obj, ["ruleType"]),
    pictureCount: intOrNull(pick(obj, ["detectionPicturesNumber"])),
  };
};

const fromXml = (raw) => {
  if (!raw.includes("<")) return null;
  const eventType = textOf(raw, "eventType");
  if (!eventType) return null;
  const pictureText = textOf(raw, "detectionPicturesNumber");
  return {
    eventType,
    eventState: textOf(raw, "eventState"),
    dateTime: textOf(raw, "dateTime"),
    channelId: intOrNull(textOf(raw, "channelID")),
    channelName: textOf(raw, "channelName"),
    regionId: intOrNull(textOf(raw, "regionID")),
    currTemperature: numberOrNull(textOf(raw, "currTemperature")),
    ruleTemperature: numberOrNull(textOf(raw, "ruleTemperature")),
    ruleType: textOf(raw, "ruleType"),
    pictureCount: pictureText === "" ? null : intOrNull(pictureText),
  };
};

const THERMAL_EVENT_TYPES = new Set(["tmpa", "tma"]);

/**
 * @returns {null | { kind: "heartbeat" } | { kind: "tma", eventType: string, eventState: string, dateTime: string, channelId: number|null, channelName: string, regionId: number|null, currTemperature: number|null, ruleTemperature: number|null, ruleType: string, pictureCount: number|null }}
 */
function parseTmaEvent(payloadText) {
  const raw = String(payloadText || "").replace(/^\uFEFF/, "").trim();
  if (!raw) return null;
  const parsed = raw.startsWith("{") || raw.startsWith("[") ? fromJson(raw) : fromXml(raw);
  if (!parsed) return null;
  const eventType = String(parsed.eventType || "").trim();
  const lowered = eventType.toLowerCase();
  if (lowered === "heartbeat" || lowered === "heart beat") {
    return { kind: "heartbeat" };
  }
  if (!THERMAL_EVENT_TYPES.has(lowered)) return null;
  const eventState = String(parsed.eventState || "active").trim().toLowerCase() || "active";
  return {
    kind: "tma",
    eventType: eventType.toUpperCase(),
    eventState,
    dateTime: parsed.dateTime || "",
    channelId: parsed.channelId,
    channelName: parsed.channelName || "",
    regionId: parsed.regionId,
    currTemperature: parsed.currTemperature,
    ruleTemperature: parsed.ruleTemperature,
    ruleType: parsed.ruleType || "",
    pictureCount: parsed.pictureCount,
  };
}

const expectedImageCount = (parsed) => {
  if (parsed.pictureCount == null) return parsed.eventState === "inactive" ? 0 : 2;
  return Math.min(Math.max(parsed.pictureCount, 0), 2);
};

function createThermalPartQueue() {
  let pending = null;

  const takePending = () => {
    const current = pending;
    pending = null;
    return current;
  };

  return {
    pushXml(payloadText) {
      const parsed = parseTmaEvent(payloadText);
      if (!parsed || parsed.kind === "heartbeat") {
        return { flushed: null, ready: null };
      }
      const flushed = takePending();
      const expected = expectedImageCount(parsed);
      if (expected <= 0) {
        return { flushed, ready: { parsed, images: [] } };
      }
      pending = { parsed, images: [], expected };
      return { flushed, ready: null };
    },
    pushImage(buffer) {
      if (!pending || !Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { ready: null };
      }
      pending.images.push(buffer);
      if (pending.images.length < pending.expected) {
        return { ready: null };
      }
      return { ready: takePending() };
    },
  };
}

function isThermalImagePart(contentType, body) {
  const ct = String(contentType || "");
  if (/xml|json|text\//i.test(ct)) return false;
  if (/image\/|octet-stream/i.test(ct)) return true;
  if (!Buffer.isBuffer(body) || body.length < 2) return false;
  if (body[0] === 0xff && body[1] === 0xd8) return true;
  if (body[0] === 0x89 && body[1] === 0x50) return true;
  return false;
}

module.exports = {
  parseTmaEvent,
  createThermalPartQueue,
  isThermalImagePart,
};
