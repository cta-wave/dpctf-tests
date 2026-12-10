var sessions = [];
var messageFormat = "utf8";

const VIDEO = "video";
const AUDIO = "audio";

var PLAYER_EVENT_START_BUFFERING = "onPlayerStartBuffering";
var PLAYER_EVENT_TRIGGER_PLAY = "onPlayerTriggerPlay";
var PLAYER_EVENT_TRIGGER_PAUSE = "onPlayerTriggerPause";
var PLAYER_EVENT_PLAYBACK_RATE_CHANGE = "onPlaybackRateChange";
var PLAYER_EVENT_ERROR = "onPlayerError";
var CLOSE_BUFFER_EVENT = "close_buffer";
var ALL_SEGMENTS_LOADED_EVENT = "onAllSegmentsLoaded";
var MEDIA_SOURCE_SHOULD_REINITIALIZE = "media_source_should_reinitialize";
var MEDIA_SOURCE_REINITIALIZED = "media_source_reinitialized";

function Player(video, options) {
  let instance;
  let _settings;
  let _video = video;
  _video.onerror = function (error) {
    console.error("Error " + JSON.stringify(error));
  };
  _video.addEventListener("timeupdate", handleTimeUpdate);
  _video.addEventListener("waiting", handleWaiting);
  let _duration;
  let _mediaSource;
  let _eventEmitter = new EventEmitter();

  let _videoBufferManager;
  let _audioBufferManager;
  let _protectionController;
  let _mseResetBoundaries = {};
  let _mseResetPending = false;
  let _mseResetArmed = false;
  let _reinitializing = false;
  let _resetBoundary = null;
  let _resetSafetyTimeout = null;

  var logger = options.logger;

  function init(settings) {
    if (_mediaSource) throw new Error("Player already initialized");
    if (!settings.bufferTime) settings.bufferTime = 30;
    if (!settings.parallelLoading) settings.parallelLoading = false;
    if (!settings.concatAndSplit) settings.concatAndSplit = false;
    if (!settings.outOfOrderLoading) settings.outOfOrderLoading = false;
    if (!settings.loading) settings.loading = null;
    if (!settings.useChangeType) settings.useChangeType = false;
    if ((!"autoCloseStream") in settings) {
      settings.autoCloseStream = true;
    }
    _settings = settings;
    _settings.logger = logger;

    video.addEventListener("encrypted", function (event) {
      if (event.type !== "encrypted") return;
      var config = {
        initData: event.initData,
        initDataType: event.initDataType,
      };
      _protectionController.handleEncryption(config);
    });
    video.addEventListener("playing", function (event) {
      video.autoplay = true;
    });
    video.addEventListener("error", function (event) {
      var error = video.error;
      logger.error("video error: " + error);
    });
    _eventEmitter.on(
      MEDIA_SOURCE_SHOULD_REINITIALIZE,
      function (payload) {
        requestMediaSourceReinitialization(payload);
      },
    );
    return new Promise((resolve) => {
      createMediaSource().then(function (mediaSource) {
        _mediaSource = mediaSource;
        resolve();
      });
    });
  }

  function getCurrentTime() {
    return _video.currentTime;
  }

  function setCurrentTime(currentTime) {
    _video.currentTime = currentTime;
    if (_videoBufferManager)
      _videoBufferManager.handleCurrentTimeChange(currentTime);
    if (_audioBufferManager)
      _audioBufferManager.handleCurrentTimeChange(currentTime);
  }

  function getPlaybackRate() {
    return _video.playbackRate;
  }

  function setPlaybackRate(rate) {
    _video.playbackRate = rate;
    _eventEmitter.dispatchEvent(PLAYER_EVENT_PLAYBACK_RATE_CHANGE, rate);
  }

  function getDuration() {
    return _duration;
  }

  function setDuration(duration) {
    _duration = duration;
    if (_mediaSource) {
      _mediaSource.duration = duration;
    }
    if (_videoBufferManager) _videoBufferManager.setDuration(duration);
    if (_audioBufferManager) _audioBufferManager.setDuration(duration);
  }

  function getVideo() {
    return _video;
  }

  function setBufferTime(bufferTime) {
    _settings.bufferTime = bufferTime;
    if (_videoBufferManager) _videoBufferManager.setBufferTime(bufferTime);
    if (_audioBufferManager) _audioBufferManager.setBufferTime(bufferTime);
  }

  function getBufferTime() {
    return _settings.bufferTime;
  }

  function setAppendWindow(appendWindow) {
    if (_videoBufferManager) _videoBufferManager.setAppendWindow(appendWindow);
    if (_audioBufferManager) _audioBufferManager.setAppendWindow(appendWindow);
  }

  function setMaxBackwardBuffer(maxBackwardBuffer) {
    if (_videoBufferManager)
      _videoBufferManager.setMaxBackwardBuffer(maxBackwardBuffer);
    if (_audioBufferManager)
      _audioBufferManager.setMaxBackwardBuffer(maxBackwardBuffer);
  }

  function play() {
    _eventEmitter.dispatchEvent(PLAYER_EVENT_TRIGGER_PLAY);
    return _video.play();
  }

  function playOnBufferLoaded(duration) {
    return new Promise(function (done) {
      if (
        getPreBufferedTime() >= duration ||
        getPreBufferedTime() >= getDuration()
      ) {
        play()
          .then(function () {
            done();
          })
          .catch(function (error) {
            done(error);
          });
      } else {
        var handler = function (event) {
          if (
            getPreBufferedTime() >= duration ||
            getPreBufferedTime() >= getDuration()
          ) {
            play()
              .then(function () {
                done();
              })
              .catch(function (error) {
                done(error);
              })
              .finally(function () {
                off(handler);
              });
          }
        };
        if (
          _videoBufferManager &&
          _videoBufferManager.getManifests().length > 0
        )
          on("onVideoSegmentLoaded", handler);
        if (
          _audioBufferManager &&
          _audioBufferManager.getManifests().length > 0
        )
          on("onAudioSegmentLoaded", handler);
      }
    });
  }

  function pause() {
    return new Promise(function (resolve) {
      var handlePausingFinished = function () {
        _video.removeEventListener("pause", handlePausingFinished);
        resolve();
      };
      _eventEmitter.dispatchEvent(PLAYER_EVENT_TRIGGER_PAUSE);
      _video.addEventListener("pause", handlePausingFinished);
      _video.pause();
    });
  }

  function on(eventName, callback) {
    if (
      _videoBufferManager &&
      eventName !== "onVideoManifestParsed" &&
      eventName.indexOf("Video") !== -1
    ) {
      _videoBufferManager.on(eventName.replace("Video", ""), callback);
      return;
    }
    if (
      _audioBufferManager &&
      eventName !== "onAudioManifestParsed" &&
      eventName.indexOf("Audio") !== -1
    ) {
      _audioBufferManager.on(eventName.replace("Audio", ""), callback);
      return;
    }
    _eventEmitter.on(eventName, callback);
  }

  function off(callback) {
    _eventEmitter.off(callback);
    if (_videoBufferManager) _videoBufferManager.off(callback);
    if (_audioBufferManager) _audioBufferManager.off(callback);
  }

  function loadVideo(vectorUrls) {
    if (!vectorUrls || vectorUrls.length === 0) {
      logger.warn("no video mpd provided!");
      return;
    }
    return loadMedia({ vectorUrls, mediaType: VIDEO }).then(
      ({ bufferManager, manifests }) => {
        _videoBufferManager = bufferManager;
        _videoBufferManager.setRole("video");
        _eventEmitter.dispatchEvent("onVideoManifestParsed", manifests);
      },
    );
  }

  function loadAudio(vectorUrls) {
    if (!vectorUrls || vectorUrls.length === 0) {
      logger.warn("no audio mpd provided!");
      return;
    }
    return loadMedia({ vectorUrls, mediaType: AUDIO }).then(
      ({ bufferManager, manifests }) => {
        _audioBufferManager = bufferManager;
        _audioBufferManager.setRole("audio");
        _eventEmitter.dispatchEvent("onAudioManifestParsed", manifests);
      },
    );
  }

  function loadMedia({ vectorUrls, mediaType }) {
    if (!_mediaSource) throw new Error("Player not initialized");
    return Promise.all(
      vectorUrls.map((vectorUrl, index) =>
        ManifestParser.parse(vectorUrl, index),
      ),
    ).then(function (manifests) {
      let bufferManager = new BufferManager(
        manifests,
        _mediaSource,
        _video,
        _settings,
      );
      bufferManager.on(ALL_SEGMENTS_LOADED_EVENT, function () {
        closeStream();
      });
      bufferManager.on(MEDIA_SOURCE_SHOULD_REINITIALIZE, function (payload) {
        _eventEmitter.dispatchEvent(MEDIA_SOURCE_SHOULD_REINITIALIZE, payload);
      });
      bufferManager.on("onVideoError", function (error) {
        _eventEmitter.dispatchEvent(PLAYER_EVENT_ERROR, error);
      });
      var promises = [];
      for (let manifest of manifests) {
        var bufferOffset = 0;
        for (var periodId in manifest.getPeriods()) {
          var period = manifest.getPeriods()[periodId];
          var representation;
          for (var nextRepresentation of period) {
            if (nextRepresentation.getMimeCodec().indexOf(mediaType) === -1)
              continue;
            representation = nextRepresentation;
            break;
          }
          if (!representation) {
            throw new Error(
              "No representation of type " + mediaType + " found!",
            );
          }
          var periodNumber = representation.getPeriodNumber();

          var totalSegmentsCount = manifest
            .getRepresentation(representation.getNumber(), periodNumber)
            .getTotalSegmentsCount();
          var promise = bufferManager
            .setSegments({
              representationNumber: representation.getNumber(),
              startSegment: 0,
              endSegment: totalSegmentsCount - 1,
              bufferOffset: bufferOffset,
              periodNumber: periodNumber,
            })
            .then(function (duration) {
              bufferOffset += totalSegmentsCount;
              setDuration(duration);
            });
          promises.push(promise);
          return Promise.all(promises).then(() => ({
            bufferManager,
            manifests,
          }));
        }
      }
    });
  }

  function initializeProtectionController() {
    var videoMimeCodec = "";
    if (_videoBufferManager) {
      var representation = _videoBufferManager
        .getManifests()
        .reduce(function (representations, manifest) {
          return representations.concat(manifest.getRepresentations());
        }, [])
        .find(function (representation) {
          return representation.getMimeCodec().indexOf("video") !== -1;
        });
      videoMimeCodec = representation.getMimeCodec();
    }
    var audioMimeCodec = "";
    if (_audioBufferManager) {
      var representation = _audioBufferManager
        .getManifests()
        .reduce(function (representations, manifest) {
          return representations.concat(manifest.getRepresentations());
        }, [])
        .find(function (representation) {
          return representation.getMimeCodec().indexOf("audio") !== -1;
        });
      audioMimeCodec = representation.getMimeCodec();
    }
    _protectionController = new EncryptionController(
      video,
      videoMimeCodec,
      audioMimeCodec,
      { logger: logger, dispatchEvent: _eventEmitter.dispatchEvent },
    );
  }

  function setProtectionData(config) {
    if (!_protectionController) initializeProtectionController();
    var keyId = config.keyId;
    var contentKey = config.contentKey;
    var initData = new TextEncoder().encode(JSON.stringify({ kids: [keyId] }));
    var initDataType = "keyids";
    _protectionController.handleEncryption({
      initData,
      initDataType,
      contentKey,
      keyId,
    });
  }

  function createMediaSource() {
    logger.debug("creating media source");
    return new Promise(function (resolve) {
      var mediaSource = new MediaSource();
      _video.src = URL.createObjectURL(mediaSource);
      var handleMediaSourceOpened = function () {
        mediaSource.removeEventListener("sourceopen", handleMediaSourceOpened);
        if (self.duration) {
          mediaSource.duration = self.duration;
        }
        resolve(mediaSource);
      };
      mediaSource.addEventListener("sourceopen", handleMediaSourceOpened);
    });
  }

  function requestMediaSourceReinitialization(payload) {
    if (!payload) return;
    var mediaType = payload.mediaType;
    var boundary = payload.boundary;
    if (typeof boundary !== "number" || isNaN(boundary)) return;
    var tolerance = computeResetTolerance(mediaType);
    _mseResetBoundaries[mediaType] = {
      boundary: boundary,
      tolerance: tolerance,
    };
    _mseResetPending = true;
    _mseResetArmed = false;
    _resetBoundary = null;
    logger.debug(
      "scheduling media source reinitialization at boundary " +
        boundary +
        " (" +
        mediaType +
        ", tolerance " +
        tolerance +
        ")",
    );
    startResetSafetyTimeout();
    checkResetGate();
  }

  function computeResetTolerance(mediaType) {
    var bufferManager =
      mediaType === AUDIO ? _audioBufferManager : _videoBufferManager;
    if (bufferManager) {
      var representation = bufferManager.getPlayingRepresentation();
      var frameRate = representation && representation.getFrameRate();
      if (typeof frameRate === "number" && frameRate > 0) {
        return 10 / frameRate;
      }
    }
    var fallback = _settings && _settings.mseResetTolerance;
    if (typeof fallback === "number" && fallback > 0) {
      return fallback / 1000;
    }
    return 0;
  }

  function startResetSafetyTimeout() {
    clearResetSafetyTimeout();
    _resetSafetyTimeout = setTimeout(function () {
      logger.error(
        "media source reinitialization gate not reached; " +
          "currentTime=" +
          _video.currentTime +
          ", readyState=" +
          _video.readyState +
          ", networkState=" +
          _video.networkState +
          ", paused=" +
          _video.paused +
          ", buffered=" +
          JSON.stringify(bufferRanges(_video.buffered)) +
          ", pendingBoundaries=" +
          JSON.stringify(_mseResetBoundaries),
      );
      _mseResetPending = false;
      _mseResetArmed = false;
      _mseResetBoundaries = {};
      _resetBoundary = null;
      _video.removeAttribute("src");
      _video.load();
      var error = new Error(
        "TIMEOUT: media source reinitialization gate was not reached",
      );
      _eventEmitter.dispatchEvent("onVideoError", error);
      throw error;
    }, 10000);
  }

  function bufferRanges(buffered) {
    if (!buffered) return [];
    var ranges = [];
    for (var i = 0; i < buffered.length; i++) {
      ranges.push([buffered.start(i), buffered.end(i)]);
    }
    return ranges;
  }

  function clearResetSafetyTimeout() {
    if (_resetSafetyTimeout) {
      clearTimeout(_resetSafetyTimeout);
      _resetSafetyTimeout = null;
    }
  }

  function checkResetGate() {
    if (!_mseResetPending || _mseResetArmed || _reinitializing) return;
    var currentTime = _video.currentTime;
    var boundary = 0;
    var tolerance = 0;
    for (var mediaType in _mseResetBoundaries) {
      var entry = _mseResetBoundaries[mediaType];
      if (currentTime < entry.boundary - entry.tolerance) {
        return;
      }
      if (entry.boundary > boundary) {
        boundary = entry.boundary;
        tolerance = entry.tolerance;
      } else if (entry.boundary === boundary) {
        tolerance = Math.max(tolerance, entry.tolerance);
      }
    }
    var buffered = _video.buffered;
    var isAtBufferedBoundary = false;
    for (var i = 0; buffered && i < buffered.length; i++) {
      var bufferedEnd = buffered.end(i);
      if (
        Math.abs(bufferedEnd - boundary) <= tolerance &&
        currentTime >= bufferedEnd - tolerance &&
        currentTime <= bufferedEnd
      ) {
        isAtBufferedBoundary = true;
        break;
      }
    }
    if (!isAtBufferedBoundary) return;

    _mseResetArmed = true;
    _resetBoundary = boundary;
    logger.debug("reset boundary armed at " + currentTime);
  }

  function handleResetWaiting() {
    if (!_mseResetPending || !_mseResetArmed || _reinitializing) return;

    logger.debug("reset gate reached while waiting at " + _video.currentTime);
    clearResetSafetyTimeout();
    _mseResetPending = false;
    _mseResetArmed = false;
    _mseResetBoundaries = {};
    reinitializeMediaSource();
  }

  function reinitializeMediaSource() {
    if (_reinitializing) return;
    _reinitializing = true;
    logger.debug("reinitializing media source");
    var seekTime = _resetBoundary != null ? _resetBoundary : _video.currentTime;
    _resetBoundary = null;
    video.removeAttribute("src");
    video.load();
    createMediaSource().then(function (mediaSource) {
      _mediaSource = mediaSource;
      if (_videoBufferManager) {
        _videoBufferManager.setMediaSource(mediaSource);
      }
      if (_audioBufferManager) {
        _audioBufferManager.setMediaSource(mediaSource);
      }
      setCurrentTime(seekTime);
      _reinitializing = false;
    });
  }

  function handleTimeUpdate(event) {
    _eventEmitter.dispatchEvent("onTimeUpdate", _video.currentTime);
    checkResetGate();
  }

  function handleWaiting() {
    handleResetWaiting();
  }

  function getPreBufferedTime() {
    let bufferedTime;

    if (_videoBufferManager) {
      bufferedTime = _videoBufferManager.getPreBufferedTime();
    }

    if (_audioBufferManager) {
      let bufferedAudioTime = _audioBufferManager.getPreBufferedTime();
      if (!bufferedTime) {
        bufferedTime = bufferedAudioTime;
      } else {
        bufferedTime =
          bufferedTime > bufferedAudioTime ? bufferedAudioTime : bufferedTime;
      }
    }

    return bufferedTime;
  }

  function startBuffering() {
    if (!_protectionController) initializeProtectionController();
    if (_videoBufferManager) _videoBufferManager.startBuffering();
    if (_audioBufferManager) _audioBufferManager.startBuffering();
    _eventEmitter.dispatchEvent(PLAYER_EVENT_START_BUFFERING);
  }

  function pauseBuffering() {
    if (_videoBufferManager) _videoBufferManager.pauseBuffering();
    if (_audioBufferManager) _audioBufferManager.pauseBuffering();
  }

  function closeStream() {
    logger.debug("attempting to close stream");
    if (_videoBufferManager && !_videoBufferManager.hasLoadedAllSegments()) {
      logger.debug("cannot close stream, video segments still loading");
      return;
    }
    if (_audioBufferManager && !_audioBufferManager.hasLoadedAllSegments()) {
      logger.debug("cannot close stream, audio segments still loading");
      return;
    }

    logger.debug("closing stream");
    return Promise.resolve()
      .then(function () {
        if (!_videoBufferManager) return Promise.resolve();
        return _videoBufferManager.waitForSourceBufferUpdate();
      })
      .then(function () {
        if (!_audioBufferManager) return Promise.resolve();
        return _audioBufferManager.waitForSourceBufferUpdate();
      })
      .then(function () {
        try {
          _mediaSource.endOfStream();
        } catch (error) {
          logger.error("error closing media source: " + error);
          return;
        }
      });
  }

  function truncateBuffer() {
    var promises = [];
    if (_videoBufferManager)
      promises.push(_videoBufferManager.truncateBuffer());
    if (_audioBufferManager)
      promises.push(_audioBufferManager.truncateBuffer());
    return Promise.all(promises);
  }

  //function getRepresentations() {
  //let videoRepresentations = [];
  //let audioRepresentations = [];

  //if (_videoBufferManager)
  //videoRepresentations = _videoBufferManager.getRepresentations();
  //if (_audioBufferManager)
  //audioRepresentations = _audioBufferManager.getRepresentations();

  //return videoRepresentations.concat(audioRepresentations);
  //}

  function getVideoManifests() {
    if (_videoBufferManager) return _videoBufferManager.getManifests();
    return [];
  }

  function getAudioManifests() {
    if (_audioBufferManager) return _audioBufferManager.getManifests();
    return [];
  }

  function getPlayingVideoSegment() {
    if (!_videoBufferManager) return;
    return _videoBufferManager.getPlayingSegment();
  }

  function getPlayingVideoRepresentation() {
    if (!_videoBufferManager) return;
    return _videoBufferManager.getPlayingRepresentation();
  }

  function setVideoSegments(segmentsInfo) {
    if (!_videoBufferManager) return;
    return _videoBufferManager
      .setSegments(segmentsInfo)
      .then(function (duration) {
        setDuration(duration);
      });
  }

  function getVideoSegments() {
    if (!_videoBufferManager) return;
    return _videoBufferManager.getSegments();
  }

  function setAudioSegments(segmentsInfo) {
    if (!_audioBufferManager) return;
    return _audioBufferManager
      .setSegments(segmentsInfo)
      .then(function (duration) {
        setDuration(duration);
      });
  }

  function getAudioSegments() {
    if (!_audioBufferManager) return;
    return _audioBufferManager.getSegments();
  }

  function getVideoSegmentsCount() {
    if (!_videoBufferManager) return;
    return _videoBufferManager.getSegmentsCount();
  }

  function getAudioSegmentsCount() {
    if (!_audioBufferManager) return;
    return _audioBufferManager.getSegmentsCount();
  }

  function clearVideoSegments() {
    if (!_videoBufferManager) return;
    return _videoBufferManager.clearSegments();
  }

  function clearAudioSegments() {
    if (!_audioBufferManager) return;
    return _audioBufferManager.clearSegments();
  }

  function setVideoGaps(gaps) {
    if (!_videoBufferManager) return;
    return _videoBufferManager.setGaps(gaps);
  }

  function getVideoBufferManager() {
    return _videoBufferManager;
  }

  instance = {
    init,
    getVideoManifests,
    getAudioManifests,
    getCurrentTime,
    setCurrentTime,
    getPlaybackRate,
    setPlaybackRate,
    getDuration,
    setDuration,
    getVideo,
    getPlayingVideoSegment,
    getPlayingVideoRepresentation,
    setVideoSegments,
    getVideoSegments,
    setAudioSegments,
    getAudioSegments,
    getVideoSegmentsCount,
    getAudioSegmentsCount,
    setVideoGaps,
    clearAudioSegments,
    clearVideoSegments,
    setBufferTime,
    getBufferTime,
    setAppendWindow,
    setMaxBackwardBuffer,
    on,
    off,
    startBuffering,
    pauseBuffering,
    play,
    playOnBufferLoaded,
    pause,
    loadVideo,
    loadAudio,
    getPreBufferedTime,
    setProtectionData,
    closeStream,
    truncateBuffer,
    getVideoBufferManager,
  };

  return instance;
}

Player.PLAYER_EVENT_START_BUFFERING = PLAYER_EVENT_START_BUFFERING;
Player.PLAYER_EVENT_TRIGGER_PLAY = PLAYER_EVENT_TRIGGER_PLAY;
Player.PLAYER_EVENT_PLAYBACK_RATE_CHANGE = PLAYER_EVENT_PLAYBACK_RATE_CHANGE;
Player.PLAYER_EVENT_ERROR = PLAYER_EVENT_ERROR;
Player.EVENT_CLOSE_BUFFER = CLOSE_BUFFER_EVENT;

function BufferManager(manifests, mediaSource, video, options) {
  let instance;

  let _manifests = manifests || [];
  let _mediaSource = mediaSource;
  let _video = video;
  _video.addEventListener("timeupdate", handleTimeUpdate);
  _video.addEventListener("seeking", handleSeeking);
  _video.addEventListener("waiting", handleChangeTypeStall);
  _video.addEventListener("stalled", handleChangeTypeStall);
  _video.addEventListener("waiting", handleBufferUnderrun);
  _video.addEventListener("stalled", handleBufferUnderrun);
  _video.addEventListener("playing", handleChangeTypeRecovered);
  _video.addEventListener("ended", clearChangeTypeWatch);
  let _segments = {};
  let _segmentsKeys = [];
  let _playingSegment;
  let _playingSegmentIndex = 0;
  let _gaps = [];
  let _playingRepresentation;
  let _bufferingSegment = 0;
  let _isBuffering;
  let _isBufferingSegment;
  let _isAppendingBuffer;
  let _bufferTime = options.bufferTime || 30;
  let _concatAndSplit = options.concatAndSplit || false;
  let _parallelLoading = options.parallelLoading || false;
  let _outOfOrderLoading = options.outOfOrderLoading || false;
  let _loading = options.loading || null;
  let _useChangeType = options.useChangeType;
  let _sourceBuffer;
  let _bufferQueue;
  let _bufferingPeriodNumber;
  let _lastInitSegmentUrl;
  let _currentMimeCodec;
  // changeType stall watch — deliberately separate from the without-changeType
  // re-init machinery (_mseResetPending, _reinitializing, _resetBoundary, ...).
  let _changeTypeWatchActive = false;
  let _changeTypeBoundary = null;
  let _changeTypeSafetyTimer = null;
  let _changeTypeGraceTimer = null;
  let _changeTypeFailed = false;

  var CHANGE_TYPE_SAFETY_TIMEOUT_MS = 10000;
  var CHANGE_TYPE_STALL_GRACE_MS = 5000;
  var CHANGE_TYPE_PROGRESS_THRESHOLD_MS = 2000;
  var CHANGE_TYPE_STALL_TOLERANCE_S = 0.5;

  let _initCallback = options.initCallback;
  let _maxBackwardBuffer = options.maxBackwardBuffer;
  let _appendWindowBoundaries = options.appendWindowBoundaries;
  let _currentAppendWindow = 0;
  let _timestampOffsets = options.timestampOffsets;
  let _maxBufferSizeReached = false;
  let _loadedAllSegments = false;
  let _resumeSegment = null;
  var _role = options.role || "";
  var logger = getLogger();

  let _eventEmitter = new EventEmitter();

  function getSegments() {
    return _segments;
  }

  function setSegments(segmentsInfo) {
    var representationNumber = segmentsInfo.representationNumber;
    var startSegment = parseInt(segmentsInfo.startSegment);
    var endSegment = parseInt(segmentsInfo.endSegment);
    var periodNumber = segmentsInfo.periodNumber || 0;
    var offset = segmentsInfo.segmentOffset || 0;
    var bufferOffset = segmentsInfo.bufferOffset || 0;
    var manifestIndex = segmentsInfo.manifestIndex || 0;
    var representation = _manifests[manifestIndex].getRepresentation(
      representationNumber,
      periodNumber,
    );
    if (!representation) {
      throw new Error(
        "Representation not found! m:" +
          manifestIndex +
          ", r:" +
          representationNumber +
          ", p:" +
          periodNumber,
      );
    }
    var timestampOffset = 0;
    if (offset !== 0) {
      var regularTimestamp = 0;
      for (var i = 0; i < startSegment; i++) {
        var segment = _segments[i];
        regularTimestamp += segment.getDuration();
      }
      var actualTimestamp = 0;
      for (var i = 0; i < startSegment + offset; i++) {
        var segment = representation.getSegment(i);
        actualTimestamp += segment.getDuration();
      }
      timestampOffset = regularTimestamp - actualTimestamp;
    }

    for (var i = startSegment; i <= endSegment; i++) {
      if (representation.getTotalSegmentsCount() <= i + offset)
        throw new Error(
          "Segment index in playout out of bounds: " +
            (i + offset + 1) +
            ", but only got " +
            representation.getTotalSegmentsCount(),
        );
      var segment = representation.getSegment(i + offset).copy();
      segment.setTimestampOffset(timestampOffset);
      segment.setManifestIndex(manifestIndex);
      _segments[i + bufferOffset] = segment;
    }
    _segmentsKeys = Object.keys(_segments);
    setSegmentsDuration();
    updatePlayingSegment();

    var playingSegment = _playingSegment.getNumber();
    var bufferingSegment = _bufferingSegment;
    if (playingSegment < endSegment && bufferingSegment > startSegment) {
      if (playingSegment < startSegment) {
        setBufferingSegment(startSegment);
      } else {
        setBufferingSegment(playingSegment);
      }
    }

    var totalDuration = 0;
    for (var key of _segmentsKeys) {
      var segment = _segments[key];
      if (!segment) continue;
      totalDuration += segment.getDuration();
    }
    setDuration(totalDuration); // TODO calculate total duration in setSegmentsDuration();
    return waitForSourceBufferUpdate().then(function () {
      return Promise.resolve(totalDuration);
    });
  }

  function clearSegments() {
    _segments = {};
    _segmentsKeys = [];
    _playingSegmentIndex = 0;
  }

  function getSegmentsCount() {
    return _segmentsKeys.length;
  }

  function setSegmentsDuration() {
    var segmentTime = 0;
    for (var i = 0; i < getSegmentsCount(); i++) {
      var segment = _segments[i];
      segment.startTime = segmentTime;
      segmentTime += segment.getDuration();
      segment.endTime = segmentTime;
    }
  }

  function updatePlayingSegment() {
    for (var i = 0; i < getSegmentsCount(); i++) {
      var index = (i + _playingSegmentIndex) % getSegmentsCount();
      var segment = _segments[index];
      if (
        _video.currentTime >= segment.endTime ||
        _video.currentTime < segment.startTime
      )
        continue;
      var manifestIndex = segment.getManifestIndex();
      var representation = _manifests[manifestIndex].getRepresentation(
        segment.getRepresentationNumber(),
        segment.getPeriodNumber(),
      );
      setPlayingRepresentation(representation);
      setPlayingSegment(segment);
      _playingSegmentIndex = index;
      break;
    }
  }

  function getPlayingSegment() {
    return _playingSegment;
  }

  function setPlayingSegment(segment) {
    var segmentNumber = segment.getNumber();
    var representationNumber = segment.getRepresentationNumber();
    if (
      _playingSegment &&
      _playingRepresentation.getNumber() === representationNumber &&
      _playingSegment.getNumber() === segmentNumber
    )
      return;
    _playingSegment = segment;
    _eventEmitter.dispatchEvent("onPlayingSegmentChange", segment);
  }

  function getPlayingRepresentation() {
    return _playingRepresentation;
  }

  function setPlayingRepresentation(representation) {
    if (
      _playingRepresentation &&
      _playingRepresentation.getNumber() === representation.getNumber() &&
      _playingRepresentation.getManifestIndex() ===
        representation.getManifestIndex()
    )
      return;
    _playingRepresentation = representation;
    _eventEmitter.dispatchEvent(
      "onPlayingRepresentationChange",
      _playingRepresentation,
    );
  }

  function setGaps(gaps) {
    _gaps = [];
    for (var gap of gaps) {
      _gaps.push({
        start: gap.gapStart,
        duration: gap.gapDuration,
      });
    }
  }

  function startBuffering() {
    if (_isBuffering) {
      logger.debug("start buffering: already buffering");
      return;
    }
    if (!_segments) {
      logger.debug("start buffering: no segments to buffer");
      return;
    }
    if (_parallelLoading) {
      logger.info("start buffering in parallel");
    } else {
      logger.info("start buffering sequentially");
    }
    _isBuffering = true;
    bufferVideo();
  }

  function pauseBuffering() {
    _isBuffering = false;
  }

  function bufferVideo() {
    if (!_isBuffering) return;
    var preBufferedTime = getPreBufferedTime();
    if (preBufferedTime >= _bufferTime) {
      if (!_maxBufferSizeReached) {
        _maxBufferSizeReached = true;
        logger.debug(
          "forward buffer has 'min_buffer_duration', stop buffering (ct: " +
            video.currentTime +
            ")",
        );
      }
      return;
    }
    _maxBufferSizeReached = false;
    if (_isBufferingSegment) {
      logger.debug("already buffering segment");
      return;
    }
    _isBufferingSegment = true;

    var segment = getNextBufferSegment();
    if (!segment) {
      logger.info("no more segments to buffer");
      _isBuffering = false;
      _isBufferingSegment = false;
      var updating = _sourceBuffer.updating;
      _loadedAllSegments = true;
      _eventEmitter.dispatchEvent(ALL_SEGMENTS_LOADED_EVENT);
      return;
    }
    logger.debug("next segment to buffer: " + segment.getNumber());
    bufferSegment(segment).then(function () {
      _isBufferingSegment = false;
      bufferVideo();
    });
  }

  function getPreBufferedTime() {
    var currentTime = _video.currentTime;
    var buffered = _video.buffered;
    if (!buffered || buffered.length === 0) return;
    for (var i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i)) {
        return buffered.end(i) - currentTime;
      }
    }
  }

  function getNextBufferSegment() {
    if (!_bufferingSegment && _bufferingSegment !== 0) {
      setBufferingSegment(0);
    }
    var segment = _segments[_bufferingSegment];
    if (_outOfOrderLoading && _loading) {
      var nextSegmentIndex = _loading[_bufferingSegment] - 1;
      segment = _segments[nextSegmentIndex];
    }
    return segment;
  }

  function nextBufferingSegmentIndexByIdentity(appendedSegment) {
    for (var key of _segmentsKeys) {
      if (_segments[key] === appendedSegment) {
        return parseInt(key, 10) + 1;
      }
    }
    return _bufferingSegment + 1;
  }

  function bufferSegment(segment) {
    var segmentNumber = segment.getNumber();
    var representationNumber = segment.getRepresentationNumber();
    var manifestIndex = segment.getManifestIndex();
    var representation = _manifests[manifestIndex].getRepresentation(
      representationNumber,
      segment.getPeriodNumber(),
    );
    var mimeCodec = representation.getMimeCodec();
    logger.debug(
      "buffering segment [" +
        manifestIndex +
        ", " +
        representationNumber +
        ", " +
        segmentNumber +
        "] (" +
        mimeCodec +
        ") (ct: " +
        video.currentTime +
        ")",
    );

    return new Promise(function (resolve) {
      var fetchJobs = [];

      if (segment.getChunks().length === 0) {
        fetchJobs.push({
          url: segment.getUrl(),
        });
      } else {
        logger.debug("segment has " + segment.getChunks().length + " chunks");
        for (var chunk of segment.getChunks()) {
          fetchJobs.push({
            url: chunk.resolvedUri,
            chunkNumber: chunk.number,
          });
        }
        fetchJobs.sort(function (j1, j2) {
          return j1.chunkNumber - j2.chunkNumber;
        });
      }

      if (_concatAndSplit && fetchJobs.length > 1) {
        logger.debug("concatenate and split segment chunks");
        Promise.all(
          fetchJobs.map(function (job) {
            return fetchSegment(job.url).then(function (arrayBuffer) {
              return { buffer: arrayBuffer, number: job.chunkNumber };
            });
          }),
        ).then(function (chunks) {
          chunks.sort(function (c1, c2) {
            return c1.number - c2.number;
          });

          var concatenatedBuffer = concatenateBuffers(
            chunks.map(function (chunk) {
              return chunk.buffer;
            }),
          );

          var newArrayBuffers = randomSplitBuffer(
            concatenatedBuffer,
            chunks.length * 2,
          );

          Promise.all(
            newArrayBuffers.map(function (arrayBuffer) {
              return queueBuffer({
                arrayBuffer: arrayBuffer,
                segment: segment,
              });
            }),
          ).then(resolve);
          return;
        });
      }

      var currentJob = 0;
      function bufferSegment() {
        return new Promise(function (resolveJob) {
          var fetchJob = fetchJobs[currentJob];
          var promise = fetchSegment(fetchJob.url).then(function (arrayBuffer) {
            return queueBuffer({
              arrayBuffer: arrayBuffer,
              segment: segment,
              chunkNumber: fetchJob.chunkNumber,
              lastChunk: fetchJob.chunkNumber == fetchJobs.length,
            });
          });
          if (_parallelLoading) {
            resolveJob();
          }
          promise.then(resolveJob);
        });
      }

      function bufferNextSegment() {
        bufferSegment().then(function () {
          currentJob++;
          if (currentJob === fetchJobs.length) {
            resolve();
            return;
          }
          bufferNextSegment();
        });
      }

      bufferNextSegment();
    });
  }

  function queueBuffer(bufferInfo) {
    if (!_bufferQueue) {
      _bufferQueue = [];
    }
    return new Promise(function (resolve) {
      bufferInfo.resolve = resolve;
      logger.debug("queueing segment " + bufferInfo.segment.getNumber());
      _bufferQueue.push(bufferInfo);
      appendQueuedBuffers();
    });
  }

  function appendQueuedBuffers() {
    if (_isAppendingBuffer) return;
    if (_changeTypeFailed) return;
    var bufferInfo = _bufferQueue.shift();
    if (!bufferInfo) return;

    for (var gap of _gaps) {
      var currentSegment = bufferInfo.segment;
      var segmentTime = 0;
      for (var index in _segments) {
        var segment = _segments[index];
        if (segment.getNumber() === currentSegment.getNumber()) break;
        segmentTime += segment.getDuration();
      }
      var gapStart = gap.start;
      var gapEnd = gapStart + gap.duration;
      if (segmentTime >= gapStart && segmentTime < gapEnd) {
        logger.debug(
          "discarding buffer for segment [" +
            currentSegment.getManifestIndex() +
            ", " +
            currentSegment.getRepresentationNumber() +
            ", " +
            currentSegment.getNumber() +
            "] to create gap",
        );
        bufferInfo.resolve();
        appendQueuedBuffers();
        setBufferingSegment(_bufferingSegment + 1);
        return Promise.resolve();
      }
    }

    var arrayBuffer = bufferInfo.arrayBuffer;
    var representationNumber = bufferInfo.segment.getRepresentationNumber();
    var periodNumber = bufferInfo.segment.getPeriodNumber();
    var manifestIndex = bufferInfo.segment.getManifestIndex();

    var representation = _manifests[manifestIndex].getRepresentation(
      representationNumber,
      periodNumber,
    );
    var nextMimeCodec = representation.getMimeCodec();

    if (!_sourceBuffer) {
      var mimeCodec = nextMimeCodec;
      _sourceBuffer = createSourceBuffer(_mediaSource, mimeCodec);
      _currentMimeCodec = mimeCodec;
      if (_appendWindowBoundaries) {
        for (var i = 0; i < _appendWindowBoundaries.length; i++) {
          if (
            _bufferingSegment <=
            _appendWindowBoundaries[i].lastPlayoutEntry - 1
          ) {
            _currentAppendWindow = i;
            setAppendWindow(_appendWindowBoundaries[i]);
            break;
          }
        }
      }
    }

    _isAppendingBuffer = true;

    if (_appendWindowBoundaries) {
      if (
        _bufferingSegment >
        _appendWindowBoundaries[_currentAppendWindow].lastPlayoutEntry - 1
      ) {
        _currentAppendWindow++;
        setAppendWindow(_appendWindowBoundaries[_currentAppendWindow]);
      }
    }

    var isCodecChange = nextMimeCodec !== _currentMimeCodec;
    if (!_useChangeType && isCodecChange) {
      _bufferQueue.unshift(bufferInfo);
      _isAppendingBuffer = false;
      var boundary = bufferInfo.segment.startTime;
      logger.debug(
        "signaling external codec change at " +
          boundary +
          " to " +
          nextMimeCodec,
      );
      logger.debug("next segment codec change detected, pausing buffering");
      _isBuffering = false;
      _isBufferingSegment = false;
      _resumeSegment = bufferInfo.segment.getNumber();
      _eventEmitter.dispatchEvent(MEDIA_SOURCE_SHOULD_REINITIALIZE, {
        mediaType: _role,
        boundary: boundary,
      });
      return;
    }

    var isPeriodChange = periodNumber !== _bufferingPeriodNumber;

    var initSegmentUrl = bufferInfo.segment.getInitSegmentUrl();
    var isInitSegmentChange = initSegmentUrl !== _lastInitSegmentUrl;
    _lastInitSegmentUrl = initSegmentUrl;

    var timestampOffset = bufferInfo.segment.getTimestampOffset();
    var segmentNumber = bufferInfo.segment.getNumber();
    if (_timestampOffsets && _timestampOffsets[segmentNumber]) {
      timestampOffset += _timestampOffsets[segmentNumber] / 1000.0;
    }

    if (_sourceBuffer.timestampOffset !== timestampOffset) {
      _sourceBuffer.timestampOffset = timestampOffset;
    }

    new Promise(function (resolve) {
      if (!isCodecChange && !isInitSegmentChange && !isPeriodChange) {
        resolve();
        return;
      }
      _bufferingRepresentationNumber = representationNumber;
      _bufferingPeriodNumber = periodNumber;

      if (isCodecChange && _useChangeType) {
        if (!performChangeType(nextMimeCodec, bufferInfo.segment.startTime)) {
          // The transition has already been failed through the fatal error
          // channel. Do not append the new init segment: appending it to the
          // old buffer would raise a second, masking error.
          return;
        }
      }

      logger.debug("fetching init segment");
      return fetchSegment(initSegmentUrl)
        .then(function (arrayBuffer) {
          return appendBuffer(arrayBuffer);
        })
        .then(function () {
          if (!_initCallback) return;
          return new Promise(function (resolve) {
            _initCallback(resolve);
          });
        })
        .then(resolve);
    })
      .then(function () {
        return appendBuffer(arrayBuffer);
      })
      .then(function () {
        return handleMaxBackwardBuffer();
      })
      .then(function () {
        _isAppendingBuffer = false;
        bufferInfo.resolve();
        appendQueuedBuffers();

        if (
          !bufferInfo.chunkNumber ||
          (bufferInfo.chunkNumber && bufferInfo.lastChunk)
        ) {
          setBufferingSegment(
            nextBufferingSegmentIndexByIdentity(bufferInfo.segment),
          );
        }

        _eventEmitter.dispatchEvent("onSegmentLoaded", {
          totalSegmentsLoaded: _bufferingSegment,
        });
      });
  }

  function handleMaxBackwardBuffer() {
    if (!_maxBackwardBuffer) return Promise.resolve();
    var end = video.currentTime - _maxBackwardBuffer;
    if (end <= 0) return;
    return removeBufferedRange(0, end);
  }

  function truncateBuffer() {
    return waitForSourceBufferUpdate().then(function () {
      _sourceBuffer.remove(0, video.duration);
      updateBufferingSegment();
      return waitForSourceBufferUpdate();
    });
  }

  function waitForSourceBufferUpdate() {
    if (!_sourceBuffer) return Promise.resolve();
    if (!_sourceBuffer.updating) return Promise.resolve();
    logger.debug("waiting for source buffer update");
    return new Promise(function (resolve) {
      _sourceBuffer.addEventListener(
        "updateend",
        function handleBufferAppended() {
          _sourceBuffer.removeEventListener("updateend", handleBufferAppended);
          resolve();
        },
      );
    });
  }

  function updateBufferingSegment() {
    var currentTime = video.currentTime;
    var segments = _segments;

    var bufferEdge = currentTime;
    if (_sourceBuffer) {
      var bufferedRanges = _sourceBuffer.buffered;
      var currentRange = null;
      for (var range in bufferedRanges) {
        if (range.start > currentTime || range.end < currentTime) continue;
        currentRange = range;
        break;
      }
      if (currentRange) bufferEdge = currentRange.end;
    }

    var segmentTime = 0;
    var bufferEdgeSegment = null;
    for (var i = 0; i < Object.keys(segments).length; i++) {
      var segment = segments[i];
      segmentTime += segment.getDuration();
      if (segmentTime <= bufferEdge) continue;
      bufferEdgeSegment = segment;
      break;
    }

    if (bufferEdgeSegment) setBufferingSegment(bufferEdgeSegment.getNumber());
  }

  function handleCurrentTimeChange(currentTime) {
    updateBufferingSegment();
  }

  function appendBuffer(arrayBuffer) {
    if (_video.error) {
      dispatchVideoErrorEvent(
        new Error("Video Error: " + _video.error.message),
      );
      return;
    }
    var start = null;
    return waitForSourceBufferUpdate()
      .then(function () {
        logger.debug(
          "appending buffer, size: " +
            arrayBuffer.byteLength +
            " (ct: " +
            video.currentTime +
            ")",
        );
        start = performance.now();
        try {
          _sourceBuffer.appendBuffer(arrayBuffer);
        } catch (error) {
          logger.error("source buffer append error: " + error);
          dispatchVideoErrorEvent(error);
          return Promise.reject(error);
        }
        return Promise.resolve();
      })
      .then(waitForSourceBufferUpdate)
      .then(function () {
        var duration = performance.now() - start;
        var bufferedRanges = getBufferedRange(_sourceBuffer);
        logger.debug(
          "source buffer updated, buffered ranges: " +
            JSON.stringify(bufferedRanges) +
            " (ct: " +
            video.currentTime +
            ") (dur: " +
            duration +
            " ms)",
        );
        _eventEmitter.dispatchEvent("onSourceBufferUpdate", {
          currentTime: video.currentTime,
          bufferedRanges: bufferedRanges,
          duration: duration,
          role: _role,
        });
      });
  }

  function removeBufferedRange(start, end) {
    if (!_sourceBuffer) return Promise.resolve();
    var startTime = null;
    return waitForSourceBufferUpdate()
      .then(function () {
        logger.debug(
          "removing buffered range from " +
            start +
            " to " +
            end +
            " (ct: " +
            video.currentTime +
            ")",
        );
        startTime = performance.now();
        try {
          _sourceBuffer.remove(start, end);
        } catch (error) {
          logger.error("source buffer remove error: " + error);
          dispatchVideoErrorEvent(error);
          return Promise.reject(error);
        }
        return Promise.resolve();
      })
      .then(waitForSourceBufferUpdate)
      .then(function () {
        var duration = performance.now() - startTime;
        logger.debug(
          "buffered range removed, buffered ranges: " +
            JSON.stringify(getBufferedRange(_sourceBuffer)) +
            " (ct: " +
            video.currentTime +
            ")" +
            " (dur: " +
            duration +
            " ms)",
        );
      });
  }

  function getBufferedRange(sourceBuffer) {
    if (!sourceBuffer) return [];
    var buffered = sourceBuffer.buffered;
    var ranges = [];
    for (var i = 0; i < buffered.length; i++) {
      ranges.push({
        start: buffered.start(i),
        end: buffered.end(i),
      });
    }
    return ranges;
  }

  function fetchSegment(url) {
    logger.debug(
      "fetching segment " + url + " (ct: " + video.currentTime + ")",
    );
    var start = performance.now();
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      var timeoutMillis = 5000;
      xhr.timeout = timeoutMillis;
      xhr.open("GET", url, true);
      xhr.responseType = "arraybuffer";
      xhr.send();

      xhr.onload = function () {
        var duration = performance.now() - start;
        logger.debug(
          "finished fetch request: " +
            xhr.status +
            " " +
            url +
            " (ct: " +
            video.currentTime +
            ") (dur: " +
            duration +
            " ms)",
        );
        if (xhr.status !== 200) {
          return false;
        }
        resolve(xhr.response);
      };

      xhr.addEventListener("error", function (error) {
        logger.error("segment fetch error: " + url);
        dispatchVideoErrorEvent(error);
      });
      xhr.addEventListener("timeout", function (error) {
        logger.error(
          "segment fetch timeout (" + timeoutMillis + " ms): " + url,
        );
        dispatchVideoErrorEvent(error);
      });
    });
  }

  function createSourceBuffer(mediaSource, mimeCodec) {
    logger.debug("adding source buffer for mimeCodec: " + mimeCodec);
    var sourceBuffer = mediaSource.addSourceBuffer(mimeCodec);
    sourceBuffer.addEventListener("error", function (event) {
      logger.error("source buffer error: " + event);
      dispatchVideoErrorEvent(event);
    });
    return sourceBuffer;
  }

  function concatenateBuffers(arrayBuffers) {
    var totalLength = 0;
    for (var arraybuffer of arrayBuffers) {
      totalLength += arraybuffer.byteLength;
    }
    var tmpArray = new Uint8Array(totalLength);
    var position = 0;
    for (var arraybuffer of arrayBuffers) {
      tmpArray.set(new Uint8Array(arraybuffer), position);
      position += arraybuffer.byteLength;
    }
    return tmpArray.buffer;
  }

  function randomSplitBuffer(arrayBuffer, splitNumber) {
    var newArrayBuffers = [];
    var uint8Array = new Uint8Array(arrayBuffer);
    var byteLength = uint8Array.byteLength;
    var variance = parseInt((byteLength / splitNumber) * 0.1);
    var position = 0;
    for (var i = 1; i < splitNumber; i++) {
      var splitPosition =
        (byteLength / splitNumber) * i +
        (Math.random() * variance - variance / 2);
      var splitPosition = parseInt(splitPosition);
      var arrayBuffer = uint8Array.slice(position, splitPosition).buffer;
      position = splitPosition;
      newArrayBuffers.push(arrayBuffer);
    }
    var arrayBuffer = uint8Array.slice(position, byteLength).buffer;
    newArrayBuffers.push(arrayBuffer);
    return newArrayBuffers;
  }

  function setAppendWindow(appendWindow) {
    if (!appendWindow) return;
    var start = appendWindow.start / 1000.0;
    var end = appendWindow.end / 1000.0;

    _sourceBuffer.appendWindowStart = start;
    _sourceBuffer.appendWindowEnd = end;
  }

  function getLogger() {
    if (!options.logger) {
      return console;
    }
    if (!_role) {
      return options.logger;
    }
    return {
      info: function (msg) {
        options.logger.info("[" + _role + "] " + msg);
      },
      debug: function (msg) {
        options.logger.debug("[" + _role + "] " + msg);
      },
      error: function (msg) {
        options.logger.error("[" + _role + "] " + msg);
      },
    };
  }

  function handleTimeUpdate(event) {
    handleChangeTypeProgress();
    updatePlayingSegment();
    bufferVideo();
  }

  function handleSeeking(event) {
    handleChangeTypeProgress();
    updatePlayingSegment();
    updateBufferingSegment();
    bufferVideo();
  }

  function handleBufferUnderrun(event) {
    if (_changeTypeFailed) return;
    if (!_isBuffering) return;
    logger.debug(
      "playback reported '" +
        event.type +
        "' with " +
        (getPreBufferedTime() * 1000).toFixed(0) +
        "ms buffered (ct: " +
        _video.currentTime +
        ")",
    );
    bufferVideo();
  }

  function dispatchVideoErrorEvent(error) {
    _eventEmitter.dispatchEvent("onVideoError", error);
  }

  /**
   * Perform the CTA-5003-B §8.16 changeType call, immediately and at the codec
   * boundary, and arm the stall watch that turns a device that cannot complete
   * the transition into a clean FAIL instead of a harness timeout.
   */
  function performChangeType(nextMimeCodec, boundary) {
    logger.debug("changing source buffer type to: " + nextMimeCodec);
    try {
      _sourceBuffer.changeType(nextMimeCodec);
    } catch (error) {
      failChangeTypeTransition(
        "changeType unsupported for " +
          nextMimeCodec +
          " on this device: " +
          (error && error.message ? error.message : error),
      );
      return false;
    }
    _currentMimeCodec = nextMimeCodec;
    _changeTypeWatchActive = true;
    _changeTypeBoundary = boundary;
    restartChangeTypeSafetyTimer();
    handleChangeTypeProgress();
    logger.debug(
      "started changeType stall watch for " +
        nextMimeCodec +
        " at codec boundary " +
        boundary,
    );
    return true;
  }

  /**
   * Reset the wall-clock safety timer. Playback that keeps observing
   * timeupdate near the codec boundary is healthy; a gap of
   * CHANGE_TYPE_SAFETY_TIMEOUT_MS without one means the transition stalled.
   */
  function restartChangeTypeSafetyTimer() {
    clearChangeTypeSafetyTimer();
    _changeTypeSafetyTimer = setTimeout(function () {
      if (_video.paused) {
        logger.debug(
          "changeType stall watch: playback is paused, not failing the transition",
        );
        return;
      }
      failChangeTypeTransition(
        "TIMEOUT: no playback progress near the codec boundary at " +
          _changeTypeBoundary +
          " within " +
          CHANGE_TYPE_SAFETY_TIMEOUT_MS / 1000 +
          "s after changeType to " +
          _currentMimeCodec,
      );
    }, CHANGE_TYPE_SAFETY_TIMEOUT_MS);
  }

  function handleChangeTypeProgress() {
    if (!_changeTypeWatchActive || _changeTypeBoundary === null) return;
    if (
      _video.currentTime - _changeTypeBoundary >=
      CHANGE_TYPE_PROGRESS_THRESHOLD_MS / 1000
    ) {
      logger.debug(
        "playback advanced " +
          (_video.currentTime - _changeTypeBoundary).toFixed(3) +
          "s past the codec boundary, clearing the changeType stall watch",
      );
      clearChangeTypeWatch();
      return;
    }
    restartChangeTypeSafetyTimer();
  }

  function handleChangeTypeStall(event) {
    if (!_changeTypeWatchActive || _changeTypeBoundary === null) return;
    if (
      _video.currentTime <
      _changeTypeBoundary - CHANGE_TYPE_STALL_TOLERANCE_S
    ) {
      // A stall before the codec boundary belongs to the previous
      // representation, not to the changeType transition.
      return;
    }
    logger.debug(
      "playback reported '" +
        event.type +
        "' at the codec boundary, arming the " +
        CHANGE_TYPE_STALL_GRACE_MS / 1000 +
        "s stall grace window",
    );
    restartChangeTypeSafetyTimer();
    clearChangeTypeGraceTimer();
    _changeTypeGraceTimer = setTimeout(function () {
      failChangeTypeTransition(
        "changeType transition stalled (" +
          event.type +
          ") at the codec boundary " +
          _changeTypeBoundary +
          " for " +
          _currentMimeCodec,
      );
    }, CHANGE_TYPE_STALL_GRACE_MS);
  }

  function handleChangeTypeRecovered() {
    if (!_changeTypeWatchActive) return;
    clearChangeTypeGraceTimer();
  }

  function clearChangeTypeSafetyTimer() {
    if (_changeTypeSafetyTimer) {
      clearTimeout(_changeTypeSafetyTimer);
      _changeTypeSafetyTimer = null;
    }
  }

  function clearChangeTypeGraceTimer() {
    if (_changeTypeGraceTimer) {
      clearTimeout(_changeTypeGraceTimer);
      _changeTypeGraceTimer = null;
    }
  }

  function clearChangeTypeWatch() {
    clearChangeTypeSafetyTimer();
    clearChangeTypeGraceTimer();
    _changeTypeWatchActive = false;
    _changeTypeBoundary = null;
  }

  /**
   * Fail the transition cleanly: emit the diagnostic through the player's fatal
   * error channel (which the harness turns into a FAIL on the running test)
   * after dumping the player state for the run log. Never throws, and never
   * falls back to another codec-change path.
   */
  function failChangeTypeTransition(diagnostic) {
    clearChangeTypeWatch();
    _changeTypeFailed = true;
    logger.error(
      diagnostic +
        "; currentTime=" +
        _video.currentTime +
        ", readyState=" +
        _video.readyState +
        ", networkState=" +
        _video.networkState +
        ", paused=" +
        _video.paused +
        ", buffered=" +
        JSON.stringify(getBufferedRange(_sourceBuffer)) +
        ", currentMimeCodec=" +
        _currentMimeCodec,
    );
    dispatchVideoErrorEvent(new Error(diagnostic));
  }

  function getManifests() {
    return _manifests;
  }

  function setBufferTime(bufferTime) {
    _bufferTime = bufferTime;
  }

  function setBufferingSegment(bufferingSegment) {
    logger.debug("setting buffering segment to " + bufferingSegment);
    _bufferingSegment = bufferingSegment;
  }

  function getCurrentMimeCodec() {
    return _currentMimeCodec;
  }

  function setMediaSource(mediaSource) {
    _mediaSource = mediaSource;
    _sourceBuffer = null;
    if (_resumeSegment != null) {
      logger.debug("resuming buffering from segment " + _resumeSegment);
      setBufferingSegment(_resumeSegment);
      _resumeSegment = null;
      _isBuffering = false;
      _isBufferingSegment = false;
      _isAppendingBuffer = false;
      startBuffering();
    }
    _eventEmitter.dispatchEvent(MEDIA_SOURCE_REINITIALIZED);
  }

  function setMaxBackwardBuffer(maxBackwardBuffer) {
    _maxBackwardBuffer = maxBackwardBuffer;
  }

  function setDuration(duration) {
    _duration = duration;
    _mediaSource.duration = duration;
  }

  function hasLoadedAllSegments() {
    return _loadedAllSegments;
  }

  function setRole(role) {
    _role = role;
    logger = getLogger();
  }

  instance = {
    setSegments,
    getSegments,
    getSegmentsCount,
    getPlayingSegment,
    setBufferTime,
    getCurrentMimeCodec,
    setMediaSource,
    clearSegments,
    getPlayingRepresentation,
    getPreBufferedTime,
    getManifests,
    setMaxBackwardBuffer,
    setDuration,
    startBuffering,
    pauseBuffering,
    on: _eventEmitter.on,
    off: _eventEmitter.off,
    setGaps,
    setAppendWindow,
    truncateBuffer,
    handleCurrentTimeChange,
    hasLoadedAllSegments,
    waitForSourceBufferUpdate,
    setRole,
  };

  return instance;
}

function EventEmitter() {
  let instance;

  let _eventListeners = {};

  function dispatchEvent(eventName, payload) {
    if (!(eventName in _eventListeners)) return;
    for (var eventListener of _eventListeners[eventName]) {
      eventListener(payload);
    }
  }

  function on(eventName, callback) {
    if (!(eventName in _eventListeners)) {
      _eventListeners[eventName] = [];
    }
    _eventListeners[eventName].push(callback);
  }

  function off(callback) {
    for (var eventName in _eventListeners) {
      var index = _eventListeners[eventName].indexOf(callback);
      if (index === -1) continue;
      _eventListeners[eventName].splice(index, 1);
      break;
    }
  }

  instance = {
    dispatchEvent,
    on,
    off,
  };

  return instance;
}

function EncryptionController(video, videoMimeCodec, audioMimeCodec, options) {
  var mediaKeysObject;
  var KEYSYSTEM_NAME = "org.w3.clearkey";
  var logger = options.logger;
  var dispatchEvent = options.dispatchEvent;

  var KEY_STATUS_NONE = "none";
  var KEY_STATUS_PENDING = "pending";
  var KEY_STATUS_USABLE = "usable";
  var KEY_STATUS_FAILED_UNDER_CAP = "failed-under-cap";
  var KEY_STATUS_GAVE_UP = "gave-up";

  var ATTEMPT_CAP = 2;
  var ENCRYPTION_ERROR_EVENT = "onEncryptionError";

  var keyMap = {};
  var jobQueue = [];
  var queueRunning = false;
  var associationPromise = null;
  var associationFailed = false;

  function handleEncryption(config) {
    var initData = config.initData;
    var initDataType = config.initDataType;
    var keyIdentity = hashInitData(initData);
    var entry = keyMap[keyIdentity];

    if (!entry) {
      entry = keyMap[keyIdentity] = {
        status: KEY_STATUS_NONE,
        attempts: 0,
        session: null,
        contentKey: config.contentKey,
        keyId: config.keyId,
        identity: keyIdentity,
        processing: false,
      };
    } else {
      if (config.keyId) entry.keyId = config.keyId;
      if (config.contentKey) entry.contentKey = config.contentKey;
    }

    enqueue(keyIdentity, initData, initDataType);
  }

  function enqueue(keyIdentity, initData, initDataType) {
    var entry = keyMap[keyIdentity];
    for (var i = 0; i < jobQueue.length; i++) {
      if (jobQueue[i].keyIdentity === keyIdentity) return;
    }
    if (entry && entry.processing) return;
    if (
      entry &&
      entry.status === KEY_STATUS_FAILED_UNDER_CAP &&
      hasUsableKey()
    ) {
      logger.debug(
        "ignoring re-fired encrypted event for redundant key '" +
          keyLabel(entry) +
          "' (playout already holds a usable key)",
      );
      return;
    }
    jobQueue.push({
      keyIdentity: keyIdentity,
      initData: initData,
      initDataType: initDataType,
    });
    runQueue();
  }

  function hasUsableKey() {
    for (var identity in keyMap) {
      if (
        Object.prototype.hasOwnProperty.call(keyMap, identity) &&
        keyMap[identity].status === KEY_STATUS_USABLE
      ) {
        return true;
      }
    }
    return false;
  }

  function runQueue() {
    if (queueRunning) return;
    if (jobQueue.length === 0) return;
    queueRunning = true;
    var job = jobQueue.shift();
    processJob(job).then(function () {
      queueRunning = false;
      runQueue();
    });
  }

  function processJob(job) {
    var entry = keyMap[job.keyIdentity];
    if (!entry) return Promise.resolve();

    if (
      entry.status === KEY_STATUS_USABLE ||
      entry.status === KEY_STATUS_GAVE_UP
    ) {
      return Promise.resolve();
    }

    if (
      entry.status === KEY_STATUS_FAILED_UNDER_CAP &&
      entry.attempts >= ATTEMPT_CAP
    ) {
      entry.status = KEY_STATUS_GAVE_UP;
      logger.error(
        "key '" + keyLabel(entry) + "' gave up after exceeding retry cap",
      );
      emitEncryptionError(
        entry,
        new Error("key '" + keyLabel(entry) + "' exhausted retry cap"),
      );
      return Promise.resolve();
    }

    if (entry.status === KEY_STATUS_PENDING) {
      return Promise.resolve();
    }

    entry.status = KEY_STATUS_PENDING;
    entry.processing = true;
    return initSession(job, entry).then(function () {
      entry.processing = false;
    });
  }

  function initSession(job, entry) {
    var service = function (mediaKeys) {
      if (entry.status === KEY_STATUS_USABLE) return null;
      return createAndRequest(mediaKeys, job, entry);
    };
    return ensureAssociation(job.initDataType)
      .then(service)
      .then(function (sessionError) {
        if (sessionError) return handleSessionFailure(entry, sessionError);
        return null;
      })
      .catch(function (error) {
        if (entry.status === KEY_STATUS_PENDING) {
          entry.status = KEY_STATUS_FAILED_UNDER_CAP;
        }
        return null;
      });
  }

  function ensureAssociation(initDataType) {
    if (mediaKeysObject) return Promise.resolve(mediaKeysObject);
    if (associationFailed) {
      return Promise.reject(
        new Error("media key system association failed"),
      );
    }
    if (!associationPromise) {
      associationPromise = requestMediaKeySystemAccess(initDataType)
        .then(function (keySystemAccess) {
          return keySystemAccess.createMediaKeys();
        })
        .then(function (createdMediaKeys) {
          return video.setMediaKeys(createdMediaKeys).then(function () {
            mediaKeysObject = createdMediaKeys;
            return mediaKeysObject;
          });
        })
        .catch(function (error) {
          associationFailed = true;
          logger.error(
            "failed to access media key system '" +
              KEYSYSTEM_NAME +
              "': " +
              error.message,
          );
          throw error;
        });
    }
    return associationPromise;
  }

  function requestMediaKeySystemAccess(initDataType) {
    var videoCapabilities = [];
    if (videoMimeCodec) {
      videoCapabilities.push({ contentType: videoMimeCodec });
    }
    var audioCapabilities = [];
    if (audioMimeCodec) {
      audioCapabilities.push({ contentType: audioMimeCodec });
    }
    var keySystemConfig = [
      {
        initDataTypes: [initDataType],
        audioCapabilities: audioCapabilities,
        videoCapabilities: videoCapabilities,
      },
    ];
    logger.debug(
      "using key system configuration: " + JSON.stringify(keySystemConfig),
    );
    return navigator.requestMediaKeySystemAccess(
      KEYSYSTEM_NAME,
      keySystemConfig,
    );
  }

  function createAndRequest(mediaKeys, job, entry) {
    var keySession;
    try {
      keySession = mediaKeys.createSession();
    } catch (error) {
      return Promise.resolve(error);
    }
    keySession.__keyIdentity = entry.identity;
    keySession.addEventListener("message", licenseRequestReady, false);
    keySession.addEventListener(
      "keystatuseschange",
      handleKeyStatusesChange,
      false,
    );
    return keySession.generateRequest(job.initDataType, job.initData).then(
      function () {
        logger.info("key session initialized: " + keyLabel(entry));
        return null;
      },
      function (error) {
        return error;
      },
    );
  }

  function handleSessionFailure(entry, error) {
    if (entry.status === KEY_STATUS_USABLE) {
      logger.info(
        "key '" +
          keyLabel(entry) +
          "' usable despite stale generateRequest rejection: " +
          errorMessage(error),
      );
      return null;
    }
    entry.attempts++;
    if (entry.attempts >= ATTEMPT_CAP) {
      entry.status = KEY_STATUS_GAVE_UP;
      logger.error(
        "key '" +
          keyLabel(entry) +
          "' gave up after " +
          entry.attempts +
          " attempts: " +
          errorMessage(error),
      );
      emitEncryptionError(entry, error);
    } else {
      entry.status = KEY_STATUS_FAILED_UNDER_CAP;
      logger.error(
        "key '" +
          keyLabel(entry) +
          "' session-init failed (attempt " +
          entry.attempts +
          "): " +
          errorMessage(error),
      );
    }
  }

  function emitEncryptionError(entry, error) {
    if (!dispatchEvent) return;
    dispatchEvent(ENCRYPTION_ERROR_EVENT, {
      keyId: keyLabel(entry),
      error: error,
    });
  }

  function licenseRequestReady(event) {
    var keySession = event.target;
    var message = event.message;
    var entry = keyMap[keySession.__keyIdentity];

    // ClearKey is the only system that does not require a license server URL, so we
    // handle it here when keys are specified in protection data
    if (!entry || !entry.contentKey) {
      logger.warn("no protection data for key session, cannot update");
      return;
    }
    var jsonMsg = JSON.parse(
      String.fromCharCode.apply(null, new Uint8Array(message)),
    );
    var clearkeyID = jsonMsg.kids[0];
    var keyPairs = [{ keyID: clearkeyID, key: entry.contentKey }];
    var data = toJWK(keyPairs);
    keySession.update(data).catch(function (error) {
      var detail = error && error.message ? error.message : String(error);
      logger.error(
        "ClearKey update() (license exchange) failed for key '" +
          keyLabel(entry) +
          "': " +
          detail,
      );
    });
  }

  function handleKeyStatusesChange(event) {
    var entry = keyMap[event.target.__keyIdentity];
    event.target.keyStatuses.forEach(function (status, keyId) {
      switch (status) {
        case "usable":
          logger.info("key status change: usable");
          if (entry) entry.status = KEY_STATUS_USABLE;
          break;
        case "expired":
          logger.warn("key status change: expired");
          break;
        case "status-pending":
          logger.info("key status change: status-pending");
          break;
        default:
        // Do something with |keyId| and |status|.
      }
    });
  }

  function hashInitData(initData) {
    var bytes = new Uint8Array(initData);
    var hash = 0x811c9dc5;
    var i;
    for (i = 0; i < bytes.length; i++) {
      hash ^= bytes[i];
      hash = (hash * 0x01000193) >>> 0;
    }
    return hash.toString(16);
  }

  function keyLabel(entry) {
    return entry.keyId || entry.identity;
  }

  function errorMessage(error) {
    if (error && error.message) {
      if (error.stack) return error.message + "\n" + error.stack;
      return error.message;
    }
    return String(error);
  }

  function toJWK(keyPairs) {
    let i;
    let numKeys = keyPairs.length;
    let jwk = { keys: [] };

    for (i = 0; i < numKeys; i++) {
      let key = {
        kty: "oct",
        alg: "A128KW",
        kid: keyPairs[i].keyID,
        k: keyPairs[i].key,
      };
      jwk.keys.push(key);
    }

    jwk.type = "temporary";

    let jwkString = JSON.stringify(jwk);
    const len = jwkString.length;

    // Convert JSON string to ArrayBuffer
    let buf = new ArrayBuffer(len);
    let bView = new Uint8Array(buf);
    for (i = 0; i < len; i++) bView[i] = jwkString.charCodeAt(i);
    return buf;
  }

  return {
    handleEncryption,
  };
}