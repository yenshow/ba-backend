// Isolated ISAPI device simulator. Requires a fresh loopback PostgreSQL database.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const express = require("express");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { monitorEventLoopDelay } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const sharp = require("sharp");
const { io: connect } = require(require.resolve("socket.io-client", {
  paths: [
    path.resolve(__dirname, "../../../ba-frontend-central"),
    path.resolve(__dirname, "../../../ba-frontend-construction"),
  ],
}));

const host = "127.0.0.1";
const deviceCount = 40;
const viewerCount = 5;
const boundary = "face-load-test";
const eventName = "people-counting:access-control:event";
const stateDir = path.resolve(__dirname, "../../.loadtest-state");
assert.match(process.env.DB_NAME ?? "", /^face40_loadtest(?:_[a-z0-9]+)?$/);
assert.equal(process.env.DB_HOST, host);
assert.ok(Number(process.env.DB_PORT) > 1024);
process.env.JWT_SECRET = randomBytes(32).toString("hex");
process.env.LOG_LEVEL = "warn";
process.env.NO_PROXY = [process.env.NO_PROXY, host].filter(Boolean).join(",");
process.env.LICENSE_OPEN_ALL_FEATURES = "true";

const { database } = require("../../src/config");
const db = require("../../src/database/db");
const dataPaths = require("../../src/utils/baDataPaths");
fs.mkdirSync(stateDir, { recursive: true });
const runDir = fs.mkdtempSync(path.join(stateDir, "run-"));
const pictureDir = path.join(runDir, "access-events");
dataPaths.getUploadsDir = (...segments) => path.join(runDir, ...segments);
const subscription = require("../../src/services/accessControl/isapiSubscribeService");
const websocket = require("../../src/services/websocket/websocketService");
const { generateToken } = require("../../src/services/platform/userService");
const responseHandler = require("../../src/middleware/responseHandler");
const errorHandler = require("../../src/middleware/errorHandler");
const { apiRateLimiter } = require("../../src/middleware/rateLimitMiddleware");
const { requireFeature } = require("../../src/middleware/licenseMiddleware");
const peopleCountingRoutes = require("../../src/routes/peopleCountingRoutes");

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await predicate()) return;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

function part(type, content) {
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: ${type}\r\nContent-Length: ${content.length}\r\n\r\n`),
    content,
    Buffer.from("\r\n"),
  ]);
}

const heartbeat = part("application/json", Buffer.from('{"eventType":"heartBeat"}'));

function createDevice(number, jpeg) {
  const device = { number, history: [], stream: null, searches: 0, pictures: 0, connections: 0 };
  const digest = 'Digest realm="test", nonce="test", qop="auth", algorithm=MD5';
  device.server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${host}`);
      if (!req.headers.authorization?.startsWith("Digest ")) {
        req.resume();
        res.writeHead(401, { "WWW-Authenticate": digest }).end();
        return;
      }
      if (url.pathname.endsWith("/subscribeEvent") && req.method === "POST") {
        req.resume();
        res.writeHead(200, { "Content-Type": `multipart/mixed; boundary=${boundary}` });
        res.flushHeaders();
        device.stream = res;
        device.connections++;
        res.on("close", () => {
          if (device.stream === res) device.stream = null;
        });
        res.write(heartbeat);
      } else if (url.pathname.endsWith("/System/time") && req.method === "PUT") {
        req.resume();
        res.writeHead(200).end();
      } else if (url.pathname.endsWith("/AcsEvent") && req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const condition = JSON.parse(Buffer.concat(chunks)).AcsEventCond;
        const events = device.history.filter(({ item }) =>
          item.serialNo >= condition.beginSerialNo && item.serialNo <= condition.endSerialNo,
        );
        const offset = condition.searchResultPosition;
        const list = events.slice(offset, offset + condition.maxResults).map(({ item }) => item);
        device.searches++;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ AcsEvent: {
          InfoList: list,
          numOfMatches: list.length,
          responseStatusStrg: offset + list.length < events.length ? "MORE" : "OK",
        } }));
      } else if (url.pathname.startsWith("/picture/") && req.method === "GET") {
        const event = device.history[Number(url.pathname.split("/").at(-1)) - 1];
        if (event) {
          device.pictures++;
          res.writeHead(200, { "Content-Type": "image/jpeg" }).end(event.image);
        } else {
          res.writeHead(404).end();
        }
      } else {
        req.resume();
        res.writeHead(404).end();
      }
    } catch (error) {
      console.error(error);
      res.destroy();
    }
  });
  device.capture = (phase, live) => {
    const at = Date.now();
    const serialNo = device.history.length + 1;
    const employee = `test-${number}-${serialNo}`;
    const marker = Buffer.from(employee);
    // A JPEG comment makes each image verifiable against its device and event.
    const comment = Buffer.from([0xff, 0xfe, 0, marker.length + 2]);
    const image = Buffer.concat([jpeg.subarray(0, 2), comment, marker, jpeg.subarray(2)]);
    const item = {
      major: 5, minor: 75, serialNo, employeeNoString: employee,
      time: new Date(at).toISOString(), pictureURL: `/picture/${serialNo}`,
    };
    device.history.push({ phase, image, item, at });
    if (live) {
      assert.ok(device.stream && !device.stream.destroyed, `Device ${number} disconnected`);
      device.stream.write(part("application/json", Buffer.from(JSON.stringify({
        eventType: "AccessControllerEvent",
        dateTime: item.time,
        AccessControllerEvent: item,
      }))));
      device.stream.write(part("image/jpeg", image));
    }
  };
  return device;
}

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p95: +sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(1),
    max: +sorted.at(-1).toFixed(1),
  };
}

async function main() {
  const [baseline] = await db.query(`SELECT current_database() AS name,
    (SELECT count(*)::int FROM devices) AS devices,
    (SELECT count(*)::int FROM users) AS users,
    (SELECT count(*)::int FROM isapi_access_events) AS events`);
  assert.equal(baseline.name, process.env.DB_NAME);
  assert.deepEqual([baseline.devices, baseline.users, baseline.events], [0, 0, 0],
    "Use a fresh standalone load test database");
  const jpeg = await sharp(randomBytes(512 * 384 * 3), {
    raw: { width: 512, height: 384, channels: 3 },
  }).jpeg({ quality: 90 }).toBuffer();
  const devices = Array.from({ length: deviceCount }, (_, i) => createDevice(i + 1, jpeg));
  const viewers = [];
  const app = express();
  const apiPath = "/api/people-counting";
  app.use(responseHandler);
  app.use("/api", apiRateLimiter);
  app.use(apiPath, requireFeature("people_counting"), peopleCountingRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const pictureTimes = new Map();
  const samples = [];
  const apiSamples = { site: [], report: [] };
  const apiErrors = [];
  const loads = [];
  const query = db.query;
  db.query = async (sql, params) => {
    const rows = await query(sql, params);
    if (sql.startsWith("UPDATE isapi_access_events SET picture_path")) {
      pictureTimes.set(String(params[1]), Date.now());
    }
    return rows;
  };
  let monitor;
  let heartbeats;
  try {
    const [{ id: model }] = await db.query("SELECT id FROM device_models WHERE type_code='access_control' LIMIT 1");
    const [{ id: zone }] = await db.query("INSERT INTO zones(name) VALUES ('Load test') RETURNING id");
    for (const device of devices) {
      const port = await listen(device.server);
      const config = { host, port, username: "test", password: "test" };
      const [{ id }] = await db.query(
        "INSERT INTO devices(name, model_id, type_code, config) VALUES (?, ?, 'access_control', ?) RETURNING id",
        [`Face ${device.number}`, model, JSON.stringify(config)],
      );
      device.id = id;
      const [{ id: location }] = await db.query("INSERT INTO locations(zone_id, name) VALUES (?, ?) RETURNING id",
        [zone, `Door ${device.number}`]);
      device.locationId = location;
      await db.query("INSERT INTO location_systems(location_id, system_type, system_config) VALUES (?, 'people_counting', ?)",
        [location, JSON.stringify({ data_source: "access_control", entry_device_ids: [id] })]);
    }
    const [user] = await db.query("INSERT INTO users(username, password_hash, role) VALUES ('load-test', 'unused', 'admin') RETURNING *");
    const io = websocket.initializeWebSocket(server);
    const wsPort = await listen(server);
    const token = generateToken(user);
    const baseUrl = `http://${host}:${wsPort}`;
    async function readLogs(kind, route) {
      const started = performance.now();
      const res = await fetch(baseUrl + apiPath + route, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      const body = await res.json();
      assert.ok(res.ok && body.success && Array.isArray(body.data?.logs),
        `${kind} returned ${res.status}: ${JSON.stringify(body.error)}`);
      apiSamples[kind].push(performance.now() - started);
      return body.data.logs;
    }
    for (let i = 0; i < viewerCount; i++) {
      const socket = connect(baseUrl, {
        transports: ["websocket"], auth: { token }, reconnection: false,
      });
      const received = new Map();
      viewers.push({ socket, received });
      socket.on("connect", () => socket.emit("client:hello", { app: "central" }));
      socket.on(eventName, ({ deviceId }) => {
        if (!received.has(deviceId)) received.set(deviceId, []);
        received.get(deviceId).push(Date.now());
      });
    }
    await until(() => [...io.sockets.sockets.values()].filter(
      (socket) => socket.data.userId === user.id && socket.rooms.has("app:central"),
    ).length === viewerCount, 5000, "authenticated viewers");

    const connectedCount = () => subscription.getSubscribeStatus().connectedDeviceIds.length;
    const connectAt = Date.now();
    await subscription.start();
    await until(() => connectedCount() === deviceCount, 15000, "40 ISAPI subscriptions");
    const connectMs = Date.now() - connectAt;
    console.log(`Connected ${deviceCount} devices in ${connectMs} ms`);

    heartbeats = setInterval(() => {
      for (const { stream } of devices) stream?.write(heartbeat);
    }, 30000);
    loop.enable();
    const cpuStart = process.cpuUsage();
    const loadAt = Date.now();
    monitor = setInterval(() => samples.push({
      rss: process.memoryUsage().rss,
      dbWait: db.pool.waitingCount,
    }), 25);
    const scenarios = [
      { phase: "steady", perSecond: 8, seconds: 60 },
      { phase: "burst", perSecond: 40, seconds: 30 },
    ];
    const liveCount = scenarios.reduce((sum, s) => sum + s.perSecond * s.seconds, 0);
    const gapCount = 3 * deviceCount;
    for (const { phase, perSecond, seconds } of scenarios) {
      const started = Date.now();
      for (let second = 0; second < seconds; second++) {
        for (let i = 0; i < perSecond; i++) {
          devices[(second * perSecond + i) % deviceCount].capture(phase, true);
        }
        if (second % 5 === 0) {
          loads.push(readLogs("report", "/logs?limit=50").catch((error) => apiErrors.push(error)));
          for (let i = 0; i < 4; i++) {
            const { locationId } = devices[(second + i) % deviceCount];
            loads.push(readLogs("site", `/sites/${locationId}/logs?limit=50`)
              .catch((error) => apiErrors.push(error)));
          }
        }
        await delay(Math.max(0, started + (second + 1) * 1000 - Date.now()));
      }
      console.log(`Sent ${perSecond * seconds} ${phase} events`);
    }
    await Promise.all(loads);
    assert.deepEqual(apiErrors, []);
    await until(() => pictureTimes.size >= liveCount, 15000, "live pictures");
    assert.ok(devices.every((device) => device.connections === 1), "Unexpected device reconnect under load");

    const outageAt = Date.now();
    for (const device of devices) device.stream.destroy();
    await until(() => connectedCount() === 0, 5000, "all devices disconnected");
    // 離線序號由 heartbeat 補收；與後續 live 同 device_id+serialNo 不應雙寫
    for (const device of devices) {
      for (let i = 0; i < 3; i++) device.capture("catchup", false);
    }
    await until(() => connectedCount() === deviceCount, 20000, "all devices reconnected");
    const reconnectMs = Date.now() - outageAt;
    await until(() => pictureTimes.size >= liveCount + gapCount, 30000, "caught-up pictures");
    const recoveredMs = Date.now() - outageAt;
    for (const device of devices) device.capture("resumed", true);
    const expected = liveCount + gapCount + deviceCount;
    await until(() => pictureTimes.size >= expected, 15000, "post-reconnect live pictures");
    await until(async () => (await db.query("SELECT count(*)::int AS count FROM operational_events WHERE ref_table='isapi_access_events'"))[0].count >= expected,
      15000, "asynchronous operational event writes");
    await delay(2500);
    const elapsedMs = Date.now() - loadAt;
    const cpu = process.cpuUsage(cpuStart);
    clearInterval(monitor);
    loop.disable();
    const rows = await db.query(`SELECT id, device_id, payload, picture_path, file_count,
      (extract(epoch FROM created_at)*1000)::float8 AS created_ms
      FROM isapi_access_events ORDER BY device_id, id`);
    const [{ count: operational, unique_refs: uniqueRefs }] = await db.query(
      "SELECT count(*)::int AS count, count(DISTINCT ref_id)::int AS unique_refs FROM operational_events WHERE ref_table='isapi_access_events'",
    );
    assert.equal(rows.length, expected);
    assert.equal(operational, rows.length);
    assert.equal(uniqueRefs, rows.length);
    assert.equal(fs.readdirSync(pictureDir).length, rows.length);
    assert.equal((await readLogs("report", "/logs?limit=50")).length, 50);
    assert.equal((await readLogs("site", `/sites/${devices[0].locationId}/logs?limit=50`)).length,
      Math.min(50, devices[0].history.length));
    const timings = {};
    for (const device of devices) {
      const deviceRows = rows.filter((row) => row.device_id === device.id);
      assert.equal(deviceRows.length, device.history.length);
      for (const { received } of viewers) assert.equal(received.get(device.id)?.length, device.history.length);
      for (let i = 0; i < deviceRows.length; i++) {
        const row = deviceRows[i];
        const event = device.history[i];
        assert.equal(row.payload.serialNo, event.item.serialNo);
        assert.equal(Boolean(row.payload.catchup), event.phase === "catchup");
        assert.equal(row.file_count, 1);
        assert.ok(fs.readFileSync(path.join(pictureDir, path.basename(row.picture_path))).equals(event.image),
          `Image mismatch for device ${device.id}, event ${event.item.serialNo}`);
        timings[event.phase] ??= { db: [], picture: [], ws: [] };
        timings[event.phase].db.push(row.created_ms - event.at);
        timings[event.phase].picture.push(pictureTimes.get(String(row.id)) - event.at);
        for (const { received } of viewers) timings[event.phase].ws.push(received.get(device.id)[i] - event.at);
      }
    }
    const report = {
      host: { cpu: os.cpus()[0].model, logicalCpus: os.cpus().length, ramGiB: Math.round(os.totalmem() / 2 ** 30) },
      node: process.version, dbPool: database.connectionLimit, devices: deviceCount, viewers: viewerCount,
      jpegBytes: jpeg.length, connectMs, reconnectMs, recoveredMs, operational, events: rows.length,
      catchupSearches: devices.reduce((sum, device) => sum + device.searches, 0),
      catchupImageDownloads: devices.reduce((sum, device) => sum + device.pictures, 0),
      elapsedMs, cpuCorePercent: +((cpu.user + cpu.system) / elapsedMs / 10).toFixed(1),
      nodePeakRssMiB: +(Math.max(...samples.map((sample) => sample.rss)) / 2 ** 20).toFixed(1),
      dbPoolPeakWaiters: Math.max(...samples.map((sample) => sample.dbWait)),
      nodeEventLoopP95Ms: +(loop.percentile(95) / 1e6).toFixed(1),
      apiMs: Object.fromEntries(Object.entries(apiSamples).map(([name, values]) => [
        name, { requests: values.length, ...stats(values) },
      ])),
      phases: Object.fromEntries(Object.entries(timings).map(([phase, t]) => [phase, {
        events: t.db.length, dbMs: stats(t.db), pictureMs: stats(t.picture), wsMs: stats(t.ws),
      }])),
    };
    fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    console.log(`Results: ${runDir}`);
  } finally {
    clearInterval(monitor);
    clearInterval(heartbeats);
    loop.disable();
    subscription.stop();
    for (const { socket } of viewers) socket.disconnect();
    websocket.closeWebSocket();
    for (const device of devices) {
      device.stream?.destroy();
      device.server.close();
      device.server.closeAllConnections();
    }
    db.query = query;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.close());
