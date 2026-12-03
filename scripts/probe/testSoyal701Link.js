/**
 * 701ServerSQL TCP-Link 探針（對齊 Test-701BA.ps1 的 ServerInfo／ControllerStatus／ControllerIo）
 *
 * 用法：
 *   node scripts/probe/testSoyal701Link.js --host 192.168.4.10 --user <帳號>
 *   node scripts/probe/testSoyal701Link.js --host 192.168.4.10 --port 1631 --user <帳號> --area 0 --node 1
 */

const path = require("path");

const {
  queryServerInfo,
  queryControllerStatus,
  queryControllerIo,
  parseControllerStatusRows,
  parseControllerIoRows,
} = require(path.join(
  __dirname,
  "../../src/services/accessControl/soyal/tcpLinkClient",
));

const parseArgs = (argv) => {
  const out = {
    host: "192.168.4.10",
    port: 1631,
    user: "",
    area: 0,
    node: 1,
    endNode: null,
    timeoutMs: 5000,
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
  console.log(
    "parsed:",
    JSON.stringify(
      parseControllerStatusRows(status.matched, range.startNode, range.endNode),
      null,
      2,
    ),
  );

  console.log("=== 1003 ControllerIo ===");
  const io = await queryControllerIo(link, range);
  console.log(JSON.stringify(io.matched, null, 2));
  console.log(
    "parsed:",
    JSON.stringify(parseControllerIoRows(io.matched), null, 2),
  );
};

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
