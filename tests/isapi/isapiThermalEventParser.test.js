const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  parseTmaEvent,
  createThermalPartQueue,
  isThermalImagePart,
} = require("../../src/services/thermal/isapiThermalEventParser");

const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<EventNotificationAlert>
  <channelID>2</channelID>
  <dateTime>2026-12-15T14:00:00+08:00</dateTime>
  <eventType>TMA</eventType>
  <eventState>active</eventState>
  <channelName>Thermal</channelName>
  <detectionPicturesNumber>2</detectionPicturesNumber>
  <DetectionRegionList>
    <DetectionRegionEntry>
      <regionID>3</regionID>
      <ruleTemperature>50.0</ruleTemperature>
      <currTemperature>62.5</currTemperature>
      <ruleType>highestGreater</ruleType>
    </DetectionRegionEntry>
  </DetectionRegionList>
</EventNotificationAlert>`;

test("parses TMA xml fields and ignores fireDetection", () => {
  const parsed = parseTmaEvent(sampleXml);
  assert.equal(parsed.kind, "tma");
  assert.equal(parsed.eventType, "TMA");
  assert.equal(parsed.eventState, "active");
  assert.equal(parsed.channelId, 2);
  assert.equal(parsed.regionId, 3);
  assert.equal(parsed.currTemperature, 62.5);
  assert.equal(parsed.ruleTemperature, 50);
  assert.equal(parsed.pictureCount, 2);
  assert.equal(parseTmaEvent("<eventType>fireDetection</eventType>"), null);
  assert.equal(parseTmaEvent("<eventType>heartBeat</eventType>").kind, "heartbeat");
});

test("parses TMPA precautionary alarm from YS-2TD1217", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<EventNotificationAlert>
  <channelID>2</channelID>
  <dateTime>2026-12-15T15:29:14+08:00</dateTime>
  <eventType>TMPA</eventType>
  <eventState>active</eventState>
  <channelName>熱成像半球</channelName>
  <detectionPicturesNumber>2</detectionPicturesNumber>
  <DetectionRegionList>
    <DetectionRegionEntry>
      <regionID>1</regionID>
      <TMPA>
        <ruleTemperature>35.0</ruleTemperature>
        <currTemperature>36.2</currTemperature>
        <ruleType>highest temp is higher than</ruleType>
      </TMPA>
    </DetectionRegionEntry>
  </DetectionRegionList>
</EventNotificationAlert>`;
  const parsed = parseTmaEvent(xml);
  assert.equal(parsed.kind, "tma");
  assert.equal(parsed.eventType, "TMPA");
  assert.equal(parsed.regionId, 1);
  assert.equal(parsed.currTemperature, 36.2);
  assert.equal(parsed.ruleTemperature, 35);
  assert.equal(parsed.pictureCount, 2);
});

test("queues two image parts and does not overwrite the first", () => {
  const queue = createThermalPartQueue();
  const first = queue.pushXml(sampleXml);
  assert.equal(first.ready, null);
  const thermal = Buffer.from([0xff, 0xd8, 0x01]);
  const visible = Buffer.from([0xff, 0xd8, 0x02]);
  assert.equal(isThermalImagePart("image/jpeg", thermal), true);
  const mid = queue.pushImage(thermal);
  assert.equal(mid.ready, null);
  const done = queue.pushImage(visible);
  assert.equal(done.ready.images.length, 2);
  assert.equal(done.ready.images[0][2], 0x01);
  assert.equal(done.ready.images[1][2], 0x02);
});

test("inactive with no pictures is ready immediately", () => {
  const queue = createThermalPartQueue();
  const step = queue.pushXml(
    "<EventNotificationAlert><eventType>TMA</eventType><eventState>inactive</eventState><detectionPicturesNumber>0</detectionPicturesNumber></EventNotificationAlert>",
  );
  assert.equal(step.ready.parsed.eventState, "inactive");
  assert.equal(step.ready.images.length, 0);
});
