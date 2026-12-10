/**
 * 701ServerSQL TCP-Link 探針（對齊交接：1000／1001／1003／1004／2000→87H）
 *
 * 用法：
 *   node scripts/probe/testSoyal701Link.js --host 192.168.4.10 --user <帳號>
 *   node scripts/probe/testSoyal701Link.js --host 192.168.4.10 --user <帳號> --area 0 --node 1
 *   node scripts/probe/testSoyal701Link.js ... --pulse-door --pp 0
 *   node scripts/probe/testSoyal701Link.js ... --read-user 1
 *   node scripts/probe/testSoyal701Link.js ... --write-user 1 --card 56889:64580 --allow-write
 */

const path = require("path");

const {
  queryServerInfo,
  queryControllerStatus,
  queryControllerIo,
  setControllerOutput,
  invokeProtocolHex,
  parseControllerStatusRows,
  parseControllerIoRows,
} = require(path.join(
  __dirname,
  "../../src/services/accessControl/soyal/tcpLinkClient",
));
const {
  encodeUserRecord,
  buildWriteUserHex,
  buildReadUserHex,
  buildEraseUserHex,
  decodeUserEcho24,
  isEmptyUserEcho,
} = require(path.join(
  __dirname,
  "../../src/services/accessControl/soyal/protocol/eSeriesUserRecord",
));

const parseArgs = (argv) => {
  const out = {
    host: "192.168.4.10",
    port: 1631,
    user: "",
    area: 0,
    node: 1,
    endNode: null,
    timeoutMs: 8000,
    pulseDoor: false,
    pp: 0,
    readUser: null,
    writeUser: null,
    eraseUser: null,
    card: "",
    allowWrite: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--host" && next) {
      out.host = next;
      i += 1;
    } else if (a === "--port" && next) {
      out.port = Number(next);
      i += 1;
    } else if ((a === "--user" || a === "--login") && next) {
      out.user = next;
      i += 1;
    } else if (a === "--area" && next) {
      out.area = Number(next);
      i += 1;
    } else if (a === "--node" && next) {
      out.node = Number(next);
      i += 1;
    } else if (a === "--end-node" && next) {
      out.endNode = Number(next);
      i += 1;
    } else if (a === "--timeout-ms" && next) {
      out.timeoutMs = Number(next);
      i += 1;
    } else if (a === "--pulse-door") {
      out.pulseDoor = true;
    } else if (a === "--pp" && next) {
      out.pp = Number(next);
      i += 1;
    } else if (a === "--read-user" && next) {
      out.readUser = Number(next);
      i += 1;
    } else if (a === "--write-user" && next) {
      out.writeUser = Number(next);
      i += 1;
    } else if (a === "--erase-user" && next) {
      out.eraseUser = Number(next);
      i += 1;
    } else if (a === "--card" && next) {
      out.card = next;
      i += 1;
    } else if (a === "--allow-write") {
      out.allowWrite = true;
    }
  }
  if (out.endNode == null) out.endNode = out.node;
  return out;
};

const main = async () => {
  const args = parseArgs(process.argv);
  if (!args.user) {
    console.error("請提供 --user <701 測試帳號>");
    process.exit(2);
  }

  const link = {
    host: args.host,
    port: args.port,
    loginUser: args.user,
    timeoutMs: args.timeoutMs,
  };
  const range = {
    area: args.area,
    startNode: args.node,
    endNode: args.endNode,
  };

  console.log("=== 1000 ServerInfo ===");
  const info = await queryServerInfo(link);
  console.log(JSON.stringify(info.matched, null, 2));

  console.log("=== 1001 ControllerStatus ===");
  const status = await queryControllerStatus(link, range);
  console.log(JSON.stringify(status.matched, null, 2));
  const statusRows = parseControllerStatusRows(
    status.matched,
    range.startNode,
    range.endNode,
  );
  console.log("parsed:", JSON.stringify(statusRows, null, 2));
  const target = statusRows.find((r) => r.node === args.node);
  if (target) {
    console.log(
      `機型線索 node=${target.node} online=${target.online} ctlCode=${target.ctlCode} netFamily=${target.netFamily}`,
    );
  }

  console.log("=== 1003 ControllerIo ===");
  const io = await queryControllerIo(link, range);
  console.log(JSON.stringify(io.matched, null, 2));
  console.log(
    "parsed:",
    JSON.stringify(parseControllerIoRows(io.matched), null, 2),
  );

  if (args.pulseDoor) {
    if (!args.allowWrite) {
      console.error("開門需同時加 --allow-write（會動作實體門鎖）");
      process.exit(2);
    }
    console.log(`=== 1004 Pulse door Pp=${args.pp} ===`);
    const door = await setControllerOutput(link, {
      area: args.area,
      node: args.node,
      point: args.pp,
      state: true,
      pulse: true,
    });
    console.log(JSON.stringify(door.matched, null, 2));
  }

  if (args.readUser != null) {
    console.log(`=== 2000→87H read user ${args.readUser} ===`);
    const hex = buildReadUserHex(args.readUser, 1);
    const result = await invokeProtocolHex(
      link,
      { area: args.area, node: args.node, hex },
      [3, 4],
    );
    console.log("parsedFrame:", JSON.stringify(result.parsed, null, 2));
    if (result.parsed?.kind === "data" && result.parsed.data?.length >= 24) {
      const echo = decodeUserEcho24(result.parsed.data.subarray(0, 24));
      console.log("userEcho:", {
        ...echo,
        empty: isEmptyUserEcho(echo),
        pin: echo.pin ? "(set)" : "",
      });
    }
  }

  if (args.writeUser != null) {
    if (!args.allowWrite) {
      console.error("寫卡需同時加 --allow-write");
      process.exit(2);
    }
    if (!args.card) {
      console.error("寫卡需 --card <卡號或 site:code>");
      process.exit(2);
    }
    console.log(`=== 2000→84H write user ${args.writeUser} card=${args.card} ===`);
    const record = encodeUserRecord({
      userAddress: args.writeUser,
      cardNo: args.card,
      doorBanks: ["Main", "WG"],
    });
    const hex = buildWriteUserHex(record, { withAntiPassback: false });
    const result = await invokeProtocolHex(
      link,
      { area: args.area, node: args.node, hex },
      [3, 4],
    );
    console.log("writeResult:", JSON.stringify(result.parsed, null, 2));
  }

  if (args.eraseUser != null) {
    if (!args.allowWrite) {
      console.error("刪卡需同時加 --allow-write");
      process.exit(2);
    }
    console.log(`=== 2000→85H erase user ${args.eraseUser} ===`);
    const hex = buildEraseUserHex(args.eraseUser);
    const result = await invokeProtocolHex(
      link,
      { area: args.area, node: args.node, hex },
      [3, 4],
    );
    console.log("eraseResult:", JSON.stringify(result.parsed, null, 2));
  }

  console.log("=== Phase0 checklist ===");
  console.log("- [ ] 1000／1001 通過，記錄 ver／CtlCode／NetFamily");
  console.log("- [ ] 1003 Main／WG 門磁與 Door Relay 核對");
  console.log("- [ ] （可選）--pulse-door --allow-write 實體開門");
  console.log("- [ ] --read-user／--write-user --allow-write 定版 Tx／Rx");
};

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
