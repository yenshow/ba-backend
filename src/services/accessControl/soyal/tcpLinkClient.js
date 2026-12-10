/**
 * SOYAL 701ServerSQL TCP-Link client（JSON over TCP，對齊 Test-701BA.ps1）。
 * 請求：{ l_user, cmd_array: [command] }；回應：{ resp_array: [...] }。
 */

const net = require("net");
const logger = require("../../../utils/logger");

const linkLogger = logger.createLogger("soyalTcpLink");

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const trimJsonText = (text) =>
  String(text || "").replace(/^[\uFEFF\s]+|[\s]+$/g, "");

const tryParseCompleteJson = (raw) => {
  const text = trimJsonText(raw);
  if (!text.endsWith("}")) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * @param {{ host: string, port: number, loginUser: string, timeoutMs?: number }} link
 * @param {Record<string, unknown>} command
 * @param {number} expectedResp
 */
const invokeLinkJson = (link, command, expectedResp = 3) =>
  new Promise((resolve, reject) => {
    const host = String(link?.host || "").trim();
    const port = Number(link?.port);
    const loginUser = String(link?.loginUser || "").trim();
    const timeoutMs = Math.max(500, Number(link?.timeoutMs) || DEFAULT_TIMEOUT_MS);

    if (!host) {
      reject(new Error("701 TCP-Link host 未設定"));
      return;
    }
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      reject(new Error("701 TCP-Link port 無效"));
      return;
    }
    if (!loginUser) {
      reject(new Error("701 TCP-Link 登入帳號未設定"));
      return;
    }

    const payload = JSON.stringify({
      l_user: loginUser,
      cmd_array: [command],
    });

    const client = new net.Socket();
    const chunks = [];
    let settled = false;
    let timer = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        client.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(value);
    };

    timer = setTimeout(() => {
      finish(new Error(`701 TCP-Link 逾時（${timeoutMs}ms）`));
    }, timeoutMs);

    client.once("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    client.connect(port, host, () => {
      client.write(payload, "utf8");
    });

    client.on("data", (buf) => {
      chunks.push(buf);
      const total = chunks.reduce((n, c) => n + c.length, 0);
      if (total > MAX_RESPONSE_BYTES) {
        finish(new Error("701 回應超過大小上限"));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const response = tryParseCompleteJson(raw);
      if (!response) return;

      if (response.resp_err != null) {
        finish(new Error(`701 response error: ${response.resp_err}`));
        return;
      }
      if (!Array.isArray(response.resp_array)) {
        finish(new Error("701 回應缺少 resp_array"));
        return;
      }

      const expectedList = Array.isArray(expectedResp)
        ? expectedResp.map((n) => Number(n))
        : [Number(expectedResp)];
      const matched = response.resp_array.filter(
        (row) =>
          Number(row?.c_cmd) === Number(command.c_cmd) &&
          expectedList.includes(Number(row?.c_resp)),
      );
      if (matched.length === 0) {
        const actual = (response.resp_array || [])
          .map((r) => `c_cmd=${r?.c_cmd},c_resp=${r?.c_resp}`)
          .join("; ");
        finish(
          new Error(
            `預期 c_cmd=${command.c_cmd}, c_resp∈[${expectedList.join(",")}]，實際未匹配（${actual || "empty"}）`,
          ),
        );
        return;
      }
      finish(null, { response, matched });
    });

    client.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      const response = tryParseCompleteJson(raw);
      if (!response) {
        finish(new Error(`連線關閉且無完整 JSON（${raw.length} bytes）`));
      }
    });
  });

const queryServerInfo = (link) =>
  invokeLinkJson(link, { c_cmd: 1000 }, 3);

const queryControllerStatus = (link, { area, startNode, endNode }) => {
  const start = Number(startNode);
  const end = Number(endNode ?? startNode);
  return invokeLinkJson(
    link,
    {
      c_cmd: 1001,
      Area: Number(area) || 0,
      "Start Node": start,
      "End Node": end,
      Online: "",
      CtlCode: "",
      NetFamily: "",
      PollNode: "",
    },
    3,
  );
};

const queryControllerIo = (link, { area, startNode, endNode }) => {
  const start = Number(startNode);
  const end = Number(endNode ?? startNode);
  return invokeLinkJson(
    link,
    {
      c_cmd: 1003,
      Area: Number(area) || 0,
      Start: start,
      End: end,
    },
    3,
  );
};

/**
 * 協定轉發（c_cmd=2000；Hex 從裝置功能碼起）
 * @param {{ area?: number, node: number, hex: string }} opts
 * @param {number|number[]} expectedResp 3＝有資料、4＝ACK；預設 [3,4]
 */
const invokeProtocolHex = (link, opts = {}, expectedResp = [3, 4]) => {
  const area = Number(opts.area) || 0;
  const node = Number(opts.node);
  let hex = String(opts.hex || "")
    .trim()
    .replace(/^0x/i, "")
    .replace(/\s+/g, "");
  if (!Number.isFinite(node) || node < 1) {
    return Promise.reject(new Error("701 2000 須指定有效站號"));
  }
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length < 2 || hex.length % 2 !== 0) {
    return Promise.reject(new Error("701 2000 Hex 無效"));
  }
  return invokeLinkJson(
    link,
    {
      c_cmd: 2000,
      Area: area,
      Node: Math.trunc(node),
      Hex: `0x${hex.toUpperCase()}`,
    },
    expectedResp,
  ).then((result) => {
    const row = result.matched?.[0] || {};
    const parsed = parseProtocolHexResponse(row.Hex ?? row.hex);
    return { ...result, row, parsed };
  });
};

/**
 * 解析 2000 回傳 Hex 內層短幀（7E …）
 * @returns {{ ok: boolean, kind: 'ack'|'nack'|'data'|'unknown', functionCode: number|null, sourceNode: number|null, data: Buffer|null, rawHex: string }}
 */
const parseProtocolHexResponse = (hexValue) => {
  const rawHex = String(hexValue || "")
    .trim()
    .replace(/^0x/i, "")
    .replace(/\s+/g, "");
  const empty = {
    ok: false,
    kind: "unknown",
    functionCode: null,
    sourceNode: null,
    data: null,
    rawHex,
  };
  if (!rawHex || rawHex.length % 2 !== 0) return empty;
  let buf;
  try {
    buf = Buffer.from(rawHex, "hex");
  } catch {
    return empty;
  }
  // 尋找短幀 7E
  let start = buf.indexOf(0x7e);
  if (start < 0) {
    return { ...empty, data: buf };
  }
  const frame = buf.subarray(start);
  if (frame.length < 4) return { ...empty, rawHex: frame.toString("hex") };
  // 7E | Len | NodeOr00 | Func | …
  const func = frame[3];
  const sourceNode = frame[2];
  if (func === 0x04) {
    return {
      ok: true,
      kind: "ack",
      functionCode: func,
      sourceNode,
      data: null,
      rawHex: frame.toString("hex"),
    };
  }
  if (func === 0x05) {
    return {
      ok: false,
      kind: "nack",
      functionCode: func,
      sourceNode,
      data: null,
      rawHex: frame.toString("hex"),
    };
  }
  if (func === 0x03) {
    // 7E Len 00 03 SrcId | data… | xor sum
    const dataStart = 5;
    const dataEnd = Math.max(dataStart, frame.length - 2);
    const data = frame.subarray(dataStart, dataEnd);
    return {
      ok: true,
      kind: "data",
      functionCode: func,
      sourceNode: frame[4] ?? sourceNode,
      data,
      rawHex: frame.toString("hex"),
    };
  }
  return {
    ok: true,
    kind: "unknown",
    functionCode: func,
    sourceNode,
    data: frame.subarray(4),
    rawHex: frame.toString("hex"),
  };
};

/**
 * 遠端輸出／開門（c_cmd=1004；對齊 Test-701BA SetControllerOutput）
 * @param {{ area: number, node: number, point: number, state: boolean, pulse?: boolean }} opts
 */
const setControllerOutput = (link, opts = {}) => {
  const area = Number(opts.area) || 0;
  const node = Number(opts.node);
  const point = Number(opts.point);
  if (!Number.isFinite(node) || node < 1) {
    return Promise.reject(new Error("701 門控須指定有效站號"));
  }
  if (!Number.isFinite(point) || point < 0) {
    return Promise.reject(new Error("701 門控須指定有效輸出點 Pp"));
  }
  const command = {
    c_cmd: 1004,
    Area: area,
    Node: Math.trunc(node),
    Pp: Math.trunc(point),
    State: opts.state ? 1 : 0,
  };
  if (opts.pulse) command.Value = 1;
  return invokeLinkJson(link, command, 4);
};

/**
 * 解析 1001 PollNode／Online 字串（依站號區間排列）。
 * @returns {{ node: number, polled: boolean, online: boolean|null }[]}
 */
const parseControllerStatusRows = (matchedRows, startNode, endNode) => {
  const start = Number(startNode);
  const end = Number(endNode ?? startNode);
  const out = [];

  for (const row of matchedRows || []) {
    const rowStart = Number(row["Start Node"] ?? row.Start ?? start);
    const rowEnd = Number(row["End Node"] ?? row.End ?? end);
    const poll = String(row.PollNode ?? "");
    const online = String(row.Online ?? "");
    const ctlCode = row.CtlCode != null ? String(row.CtlCode) : null;
    const netFamily = row.NetFamily != null ? String(row.NetFamily) : null;
    const area = Number(row.Area ?? 0);

    for (let node = rowStart; node <= rowEnd; node += 1) {
      const idx = node - rowStart;
      const polledChar = poll[idx];
      const onlineChar = online[idx];
      out.push({
        area,
        node,
        polled: polledChar === "1",
        online:
          onlineChar === "1" ? true : onlineChar === "0" ? false : null,
        ctlCode,
        netFamily,
        raw: {
          PollNode: poll,
          Online: online,
          CtlCode: ctlCode,
          NetFamily: netFamily,
        },
      });
    }
  }
  return out;
};

const normalizeIoState = (value, on, off) => {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const state = String(value ?? "").trim().replace(/[,\s]+$/, "").toLowerCase();
  if (state === "1" || on.includes(state)) return true;
  if (state === "0" || off.includes(state)) return false;
  return null;
};

const normalizeIoPoint = (value) => {
  if (value == null) return null;
  const point = typeof value === "object" ? value : { Door: value };
  return {
    door: normalizeIoState(point.Door ?? point.door, ["open"], ["close", "closed"]),
    doorRelay: normalizeIoState(point["Door Relay"] ?? point.doorRelay ?? point.Relay, ["on"], ["off"]),
    alarming: normalizeIoState(point.Alarming ?? point.alarming, ["on"], ["off"]),
  };
};

/**
 * 解析 1003 Main／WG I/O。
 */
const parseControllerIoRows = (matchedRows) => {
  const out = [];
  for (const row of matchedRows || []) {
    const area = Number(row.Area ?? 0);
    const stations = Array.isArray(row.Array) ? row.Array : [row];
    for (const station of stations) {
      const node = Number(station?.Node ?? station?.Start ?? station?.["Start Node"] ?? station?.node);
      if (!Number.isInteger(node) || node < 1) continue;
      const channels = Array.isArray(station.SubArray) ? station.SubArray : [];
      const byChannel = new Map(channels.map((channel) => [channel?.SubNode, channel]));
      out.push({
        area,
        node,
        main: normalizeIoPoint(byChannel.get("Main") ?? station.Main ?? station.main),
        wg: normalizeIoPoint(byChannel.get("WG") ?? station.WG ?? station.wg ?? station.Wg),
        raw: station,
      });
    }
  }
  return out;
};

module.exports = {
  invokeLinkJson,
  invokeProtocolHex,
  parseProtocolHexResponse,
  queryServerInfo,
  queryControllerStatus,
  queryControllerIo,
  setControllerOutput,
  parseControllerStatusRows,
  parseControllerIoRows,
  sleep,
  linkLogger,
};
