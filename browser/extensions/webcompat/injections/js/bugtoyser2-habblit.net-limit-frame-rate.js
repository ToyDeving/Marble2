/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

/**
 * Toyser: Habblit redraws its game on every display refresh (144 times a
 * second on fast monitors). That keeps the GPU busy enough to make the rest
 * of the browser stutter, e.g. dragging tabs. A 2D game looks the same at 60
 * frames a second, so run its animation frame callbacks at about that rate.
 */

if (!window.__toyserHabblitFrameRateLimit) {
  Object.defineProperty(window, "__toyserHabblitFrameRateLimit", {
    configurable: false,
    value: true,
  });

  // Every other frame at 144Hz (72 fps), every frame at 60Hz.
  const MIN_FRAME_MS = 1000 / 75;
  const nativeRequest = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  let lastFrameTime = -Infinity;
  let nextId = 1;

  const schedule = (id, callback) => {
    pending.set(
      id,
      nativeRequest(time => {
        if (time != lastFrameTime && time - lastFrameTime < MIN_FRAME_MS) {
          schedule(id, callback);
          return;
        }
        lastFrameTime = time;
        pending.delete(id);
        callback(time);
      })
    );
  };

  window.requestAnimationFrame = function requestAnimationFrame(callback) {
    const id = nextId++;
    schedule(id, callback);
    return id;
  };

  window.cancelAnimationFrame = function cancelAnimationFrame(id) {
    const nativeId = pending.get(id);
    if (nativeId !== undefined) {
      nativeCancel(nativeId);
      pending.delete(id);
    }
  };
}
