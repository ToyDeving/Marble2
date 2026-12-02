/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Toyser: freezes a page in a tab the user hasn't looked at for a while.
 * Its timers, animations and workers stop, so it stops using the processor,
 * but the page stays exactly as it was. It wakes up by itself as soon as it
 * is shown again. See TabUnloader.sleepInactiveTabs().
 */
export class ToyserTabFreezeChild extends JSWindowActorChild {
  receiveMessage(message) {
    if (message.name == "Freeze") {
      this.#freeze();
    }
  }

  #frozen = false;

  #freeze() {
    let doc = this.document;
    if (this.#frozen || !doc || doc.visibilityState == "visible") {
      return;
    }
    this.contentWindow.windowUtils.suspendTimeouts();
    this.#frozen = true;
    doc.addEventListener("visibilitychange", this, { mozSystemGroup: true });
  }

  handleEvent(event) {
    if (event.type == "visibilitychange" && this.document.visibilityState == "visible") {
      this.#thaw();
    }
  }

  #thaw() {
    if (!this.#frozen) {
      return;
    }
    this.#frozen = false;
    this.document?.removeEventListener("visibilitychange", this, {
      mozSystemGroup: true,
    });
    this.contentWindow?.windowUtils.resumeTimeouts();
  }

  didDestroy() {
    this.#frozen = false;
  }
}
