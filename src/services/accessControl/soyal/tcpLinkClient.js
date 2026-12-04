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

      const matched = response.resp_array.filter(
        (row) =>
          Number(row?.c_cmd) === Number(command.c_cmd) &&
          Number(row?.c_resp) === Number(expectedResp),
      );
      if (matched.length === 0) {
        finish(
          new Error(
            `預期 c_cmd=${command.c_cmd}, c_resp=${expectedResp}，實際未匹配`,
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

const normalizeIoPoint = (value) => {
  if (value == null) return null;
  if (typeof value === "object") {
    return {
      door: value.Door ?? value.door ?? null,
      doorRelay: value["Door Relay"] ?? value.doorRelay ?? value.Relay ?? null,
      alarming: value.Alarming ?? value.alarming ?? null,
    };
  }
  return { door: String(value), doorRelay: null, alarming: null };
};

/**
 * 解析 1003 Main／WG I/O。
 */
const parseControllerIoRows = (matchedRows) => {
  const out = [];
  for (const row of matchedRows || []) {
    const area = Number(row.Area ?? 0);
    const node = Number(
      row.Node ?? row.Start ?? row["Start Node"] ?? row.node ?? 0,
    );
    out.push({
      area,
      node,
      main: normalizeIoPoint(row.Main ?? row.main),
      wg: normalizeIoPoint(row.WG ?? row.wg ?? row.Wg),
      raw: row,
    });
  }
  return out;
};

module.exports = {
  invokeLinkJson,
  queryServerInfo,
  queryControllerStatus,
  queryControllerIo,
  setControllerOutput,
  parseControllerStatusRows,
  parseControllerIoRows,
  sleep,
  linkLogger,
};
