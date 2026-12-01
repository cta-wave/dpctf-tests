const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

global.window = global;

eval(fs.readFileSync(path.join(__dirname, "..", "lib", "player.js"), "utf8"));

function makeVideo() {
  const handlers = {};
  const video = {
    currentTime: 0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    error: null,
    src: null,
    readyState: 4,
    networkState: 1,
    paused: false,
    addEventListener: (type, cb) => {
      (handlers[type] = handlers[type] || []).push(cb);
    },
    removeEventListener: () => {},
    play: () => Promise.resolve(),
    pause: () => {},
    fire: (type) => {
      for (const cb of handlers[type] || []) cb({ type });
    },
  };
  return video;
}

function makeSourceBuffer(changeTypeImpl) {
  return {
    updating: false,
    timestampOffset: 0,
    duration: 0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    addEventListener: () => {},
    removeEventListener: () => {},
    appendBuffer: () => {},
    remove: () => {},
    changeType: changeTypeImpl,
  };
}

function makeMediaSource(sourceBuffer) {
  return { addSourceBuffer: () => sourceBuffer, duration: 0 };
}

function makeSegment(number, repNumber, periodNumber, startTime) {
  const segment = {
    getNumber: () => number,
    getRepresentationNumber: () => repNumber,
    getPeriodNumber: () => periodNumber,
    getManifestIndex: () => 0,
    getDuration: () => 10,
    getInitSegmentUrl: () => "/init-" + repNumber,
    getTimestampOffset: () => 0,
    getChunks: () => [],
    getUrl: () => "/seg-" + repNumber + "-" + number,
    startTime,
    endTime: startTime + 10,
    setTimestampOffset: () => {},
    setManifestIndex: () => {},
  };
  return {
    ...segment,
    copy: () => ({ ...segment }),
  };
}

function makeRepresentation(number, periodNumber, mimeCodec, totalSegments) {
  return {
    getNumber: () => number,
    getPeriodNumber: () => periodNumber,
    getManifestIndex: () => 0,
    getMimeCodec: () => mimeCodec,
    getTotalSegmentsCount: () => totalSegments,
    getSegment: (i) => makeSegment(i, number, periodNumber, i * 10),
  };
}

function makeManifest(representations) {
  return {
    getRepresentation: (number, periodNumber) =>
      representations.find(
        (r) => r.getNumber() === number && r.getPeriodNumber() === periodNumber,
      ),
    getRepresentations: () => representations,
  };
}

function mockXHR() {
  global.__requests = [];
  global.XMLHttpRequest = class {
    constructor() {
      this.status = 200;
      this.response = new ArrayBuffer(16);
    }
    open(method, url) {
      this.url = url;
    }
    send() {
      global.__requests.push(this.url);
      setTimeout(() => this.onload && this.onload(), 0);
    }
    addEventListener() {}
  };
}

const AVC = 'video/mp4; codecs="avc1.64001f"';
const HEVC = 'video/mp4; codecs="hvc1.1.6.L93.B0"';

function buildManager({ changeTypeImpl }) {
  const video = makeVideo();
  const sourceBuffer = makeSourceBuffer(changeTypeImpl);
  const mediaSource = makeMediaSource(sourceBuffer);
  const avc = makeRepresentation(0, 0, AVC, 2);
  const hevc = makeRepresentation(1, 0, HEVC, 2);
  const manifest = makeManifest([avc, hevc]);
  const options = {
    useChangeType: true,
    logger: { error: () => {}, info: () => {}, debug: () => {} },
  };
  const bm = new BufferManager([manifest], mediaSource, video, options);
  return { video, sourceBuffer, mediaSource, bm };
}

async function waitFor(fn, timeoutMs = 500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function poll() {
      if (fn()) return resolve();
      if (Date.now() - start > timeoutMs) {
        return reject(new Error("waitFor timed out"));
      }
      setTimeout(poll, 5);
    })();
  });
}

async function tickUntil(t, fn, maxTicks = 5000) {
  for (let i = 0; i < maxTicks; i++) {
    if (fn()) return;
    t.mock.timers.tick(1);
    await Promise.resolve();
  }
  throw new Error("tickUntil timed out");
}

function queueCodecChange(bm) {
  bm.setSegments({
    representationNumber: 0,
    startSegment: 0,
    endSegment: 0,
    bufferOffset: 0,
    periodNumber: 0,
    manifestIndex: 0,
  });
  bm.setSegments({
    representationNumber: 1,
    startSegment: 1,
    endSegment: 1,
    bufferOffset: 0,
    periodNumber: 0,
    manifestIndex: 0,
  });
}

test("changeType is called immediately at the codec boundary and the mime codec updates", async () => {
  mockXHR();
  const calls = [];
  const { video, bm } = buildManager({
    changeTypeImpl: (mime) => calls.push(mime),
  });
  await queueCodecChange(bm);
  bm.startBuffering();
  await waitFor(() => calls.length === 1);
  assert.deepStrictEqual(calls, [HEVC]);
  assert.strictEqual(bm.getCurrentMimeCodec(), HEVC);
  video.fire("ended");
});

test("a changeType that throws NotSupportedError fails cleanly with a diagnostic and keeps the old codec", async () => {
  mockXHR();
  const errors = [];
  const { bm } = buildManager({
    changeTypeImpl: () => {
      const error = new Error("unsupported mime type");
      error.name = "NotSupportedError";
      throw error;
    },
  });
  bm.on("onVideoError", (err) => errors.push(err));
  await queueCodecChange(bm);
  bm.startBuffering();
  await waitFor(() => errors.length === 1);
  assert.match(errors[0].message, /changeType unsupported/);
  assert.match(errors[0].message, /NotSupportedError|unsupported mime type/);
  assert.strictEqual(bm.getCurrentMimeCodec(), AVC);

  // The buffering path must stop: appending the new init segment to the old
  // buffer would raise a second error and mask the diagnostic.
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    !global.__requests.some((url) => /\/init-1$/.test(url)),
    "no init segment fetch after a failed changeType: " +
      JSON.stringify(global.__requests),
  );
});

test("buffering ahead of playback does not arm the safety timeout while playback is still before the boundary", async (t) => {
  mockXHR();
  const errors = [];
  const { video, bm } = buildManager({ changeTypeImpl: () => {} });
  bm.on("onVideoError", (err) => errors.push(err));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  queueCodecChange(bm);
  bm.startBuffering();
  await tickUntil(t, () => bm.getCurrentMimeCodec() === HEVC);

  // changeType happened while playback was at 0s, but the boundary is at 10s.
  // Regular timeupdates reset the safety timer, so 27s of wall clock before
  // the boundary must not produce a false fail.
  for (let ct = 1; ct <= 9; ct++) {
    video.currentTime = ct;
    video.fire("timeupdate");
    t.mock.timers.tick(3000);
  }
  t.mock.timers.reset();

  assert.strictEqual(errors.length, 0);
});

test("waiting at the codec boundary fails cleanly after the grace window (no throw)", async (t) => {
  mockXHR();
  const errors = [];
  const { video, bm } = buildManager({ changeTypeImpl: () => {} });
  bm.on("onVideoError", (err) => errors.push(err));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  queueCodecChange(bm);
  bm.startBuffering();
  await tickUntil(t, () => bm.getCurrentMimeCodec() === HEVC);

  video.currentTime = 10;
  video.fire("waiting");
  t.mock.timers.tick(6000);
  t.mock.timers.reset();

  assert.strictEqual(errors.length, 1);
  assert.match(errors[0].message, /changeType transition stalled \(waiting\)/);
});

test("waiting before the codec boundary is not attributed to the transition", async (t) => {
  mockXHR();
  const errors = [];
  const { video, bm } = buildManager({ changeTypeImpl: () => {} });
  bm.on("onVideoError", (err) => errors.push(err));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  queueCodecChange(bm);
  bm.startBuffering();
  await tickUntil(t, () => bm.getCurrentMimeCodec() === HEVC);

  video.currentTime = 2;
  video.fire("waiting");
  t.mock.timers.tick(6000);
  t.mock.timers.reset();

  assert.strictEqual(errors.length, 0);
});

test("a stall at the boundary that recovers with real progress does not fail", async (t) => {
  mockXHR();
  const errors = [];
  const { video, bm } = buildManager({ changeTypeImpl: () => {} });
  bm.on("onVideoError", (err) => errors.push(err));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  queueCodecChange(bm);
  bm.startBuffering();
  await tickUntil(t, () => bm.getCurrentMimeCodec() === HEVC);

  video.currentTime = 10;
  video.fire("waiting");
  t.mock.timers.tick(2000);
  video.fire("playing");
  video.currentTime = 12.5;
  video.fire("timeupdate");
  t.mock.timers.tick(11000);
  t.mock.timers.reset();

  assert.strictEqual(errors.length, 0);
});

test("playback that advances past the boundary clears the watch without a 'playing' event", async (t) => {
  mockXHR();
  const errors = [];
  const { video, bm } = buildManager({ changeTypeImpl: () => {} });
  bm.on("onVideoError", (err) => errors.push(err));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  queueCodecChange(bm);
  bm.startBuffering();
  await tickUntil(t, () => bm.getCurrentMimeCodec() === HEVC);

  video.currentTime = 13;
  video.fire("timeupdate");
  t.mock.timers.tick(11000);
  t.mock.timers.reset();

  assert.strictEqual(errors.length, 0);
});

test("no progress near the boundary trips the 10s safety timeout with state dumped", async (t) => {
  mockXHR();
  const errors = [];
  const { video, bm } = buildManager({ changeTypeImpl: () => {} });
  bm.on("onVideoError", (err) => errors.push(err));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  queueCodecChange(bm);
  bm.startBuffering();
  await tickUntil(t, () => bm.getCurrentMimeCodec() === HEVC);

  video.currentTime = 9.9;
  video.fire("timeupdate");
  t.mock.timers.tick(11000);
  t.mock.timers.reset();

  assert.strictEqual(errors.length, 1);
  assert.match(errors[0].message, /TIMEOUT: no playback progress/);
});
