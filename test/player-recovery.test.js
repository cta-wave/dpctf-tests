const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

global.window = global;

eval(fs.readFileSync(path.join(__dirname, "..", "lib", "player.js"), "utf8"));

function mockVideo() {
  const handlers = {};
  const video = {
    onerror: null,
    currentTime: 0,
    playbackRate: 1.0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    src: null,
    readyState: 4,
    networkState: 1,
    paused: false,
    addEventListener: (event, handler) => {
      (handlers[event] = handlers[event] || []).push(handler);
    },
    removeEventListener: () => {},
    play: () => Promise.resolve(),
    pause: () => {},
    fire(event) {
      (handlers[event] || []).forEach((handler) => handler({ type: event }));
    },
  };
  return video;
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

function makeSegment(number, representationNumber, startTime) {
  const segment = {
    getNumber: () => number,
    getRepresentationNumber: () => representationNumber,
    getPeriodNumber: () => 0,
    getManifestIndex: () => 0,
    getDuration: () => 10,
    getInitSegmentUrl: () => "/init-" + representationNumber,
    getTimestampOffset: () => 0,
    getChunks: () => [],
    getUrl: () => "/seg-" + representationNumber + "-" + number,
    startTime,
    endTime: startTime + 10,
    setTimestampOffset: () => {},
    setManifestIndex: () => {},
  };
  return { ...segment, copy: () => ({ ...segment }) };
}

function makeRepresentation() {
  return {
    getNumber: () => 0,
    getPeriodNumber: () => 0,
    getManifestIndex: () => 0,
    getMimeCodec: () => 'video/mp4; codecs="avc1.64001f"',
    getTotalSegmentsCount: () => 2,
    getSegment: (i) => makeSegment(i, 0, i * 10),
  };
}

function makeManifest(representation) {
  return {
    getRepresentation: () => representation,
    getRepresentations: () => [representation],
  };
}

function makeSourceBuffer() {
  return {
    updating: false,
    timestampOffset: 0,
    duration: 0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    addEventListener: () => {},
    removeEventListener: () => {},
    appendBuffer: () => {},
    remove: () => {},
    changeType: () => {},
  };
}

function buildManager(bufferTime = 30) {
  const video = mockVideo();
  const sourceBuffer = makeSourceBuffer();
  const mediaSource = { addSourceBuffer: () => sourceBuffer, duration: 0 };
  const manifest = makeManifest(makeRepresentation());
  const options = {
    bufferTime,
    logger: { error: () => {}, info: () => {}, debug: () => {} },
  };
  const bm = new BufferManager([manifest], mediaSource, video, options);
  bm.setSegments({
    representationNumber: 0,
    startSegment: 0,
    endSegment: 1,
    bufferOffset: 0,
    periodNumber: 0,
    manifestIndex: 0,
  });
  return { video, bm };
}

function setBufferedUpTo(video, end) {
  video.buffered = { length: 1, start: () => 0, end: () => end };
}

test("a plain buffer underrun resumes buffering instead of stalling forever", () => {
  mockXHR();
  const { video, bm } = buildManager();

  setBufferedUpTo(video, 100);
  bm.startBuffering();
  assert.deepStrictEqual(global.__requests, []);

  video.currentTime = 4;
  setBufferedUpTo(video, 4);
  video.fire("waiting");

  assert.deepStrictEqual(global.__requests, ["/seg-0-0"]);
});

test("a waiting above min_buffer_duration does not append more data", () => {
  mockXHR();
  const { video, bm } = buildManager(0.1);

  setBufferedUpTo(video, 100);
  bm.startBuffering();

  video.currentTime = 3.886923;
  setBufferedUpTo(video, 4.0);
  video.fire("waiting");

  assert.deepStrictEqual(global.__requests, []);
});

test("a stalled event is treated like a waiting underrun", () => {
  mockXHR();
  const { video, bm } = buildManager();

  setBufferedUpTo(video, 100);
  bm.startBuffering();

  video.currentTime = 4;
  setBufferedUpTo(video, 4);
  video.fire("stalled");

  assert.deepStrictEqual(global.__requests, ["/seg-0-0"]);
});

test("no underrun recovery after buffering is paused", () => {
  mockXHR();
  const { video, bm } = buildManager();

  setBufferedUpTo(video, 100);
  bm.startBuffering();
  bm.pauseBuffering();

  video.currentTime = 4;
  setBufferedUpTo(video, 4);
  video.fire("waiting");
  video.fire("stalled");

  assert.deepStrictEqual(global.__requests, []);
});
