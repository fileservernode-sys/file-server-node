/**
 * ZdexCloud Minimal Browser WebRTC Receiver Mount Helper (Phase 22.4)
 *
 * Provides a self-contained, DOM-safe controller binding a `<video>` receiver widget
 * and lifecycle page-exit handlers (`pagehide`, `beforeunload`, `visibilitychange`)
 * without introducing Phase 23 Camera dashboard UI or unauthenticated public routes.
 */
(function(root, factory) {
  'use strict';
  let receiverDep = null;
  if (typeof module === 'object' && module.exports) {
    receiverDep = require('./camera-webrtc-receiver.js');
  } else if (root && root.ZdexCameraWebRtcReceiver) {
    receiverDep = root.ZdexCameraWebRtcReceiver;
  }
  const api = factory(receiverDep);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ZdexCameraReceiverMount = api;
  }
  if (typeof window !== 'undefined' && window !== root) {
    window.ZdexCameraReceiverMount = api;
  }
}(typeof self !== 'undefined' ? self : this, function(ReceiverMod) {
  'use strict';

  function mountMinimalCameraReceiver(params) {
    const {
      videoElement,
      statusElement,
      playbackButton,
      cameraId,
      receiverOptions
    } = params || {};

    if (!ReceiverMod || !ReceiverMod.CameraWebRtcReceiver) {
      throw new Error('ZdexCameraWebRtcReceiver must be loaded prior to mounting.');
    }

    const receiver = new ReceiverMod.CameraWebRtcReceiver({
      ...(receiverOptions || {}),
      onStateChange: (snapshot) => {
        if (statusElement) {
          statusElement.textContent = snapshot.isStreamingRendered
            ? `Streaming rendered (${snapshot.videoWidth}x${snapshot.videoHeight}, ${snapshot.transportPath})`
            : `${snapshot.stage}${snapshot.lastErrorCode ? ` (${snapshot.lastErrorCode})` : ''}`;
        }
        if (playbackButton) {
          playbackButton.hidden = !snapshot.autoplayBlocked;
        }
        if (receiverOptions && typeof receiverOptions.onStateChange === 'function') {
          receiverOptions.onStateChange(snapshot);
        }
      }
    });

    if (videoElement) {
      receiver.attachVideoElement(videoElement);
    }

    const onPlayClick = () => {
      void receiver.retryPlayback();
    };
    if (playbackButton && typeof playbackButton.addEventListener === 'function') {
      playbackButton.hidden = true;
      playbackButton.addEventListener('click', onPlayClick);
    }

    const onPageExit = () => {
      receiver.dispose();
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onPageExit);
      window.addEventListener('beforeunload', onPageExit);
    }

    return {
      receiver,
      start: () => receiver.startViewing(cameraId),
      stop: (reason) => receiver.stop(reason),
      unmount: () => {
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('pagehide', onPageExit);
          window.removeEventListener('beforeunload', onPageExit);
        }
        if (playbackButton && typeof playbackButton.removeEventListener === 'function') {
          playbackButton.removeEventListener('click', onPlayClick);
        }
        receiver.dispose();
      }
    };
  }

  return {
    mountMinimalCameraReceiver
  };
}));
