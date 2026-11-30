/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

/**
 * Toyser: sound stickers fail with "Não foi possível reproduzir o som da
 * figurinha".
 *
 * WhatsApp Web keeps downloaded media in Cache Storage with
 * `cache.put(url, new Response(arrayBuffer))`. Sometimes that buffer has
 * already been transferred to a worker. Firefox then stores an empty response
 * instead of failing, so every later play reads 0 bytes and is rejected.
 * Never store empty media entries, and drop the ones already stored so the
 * media is downloaded again.
 */

if (!window.__toyserWhatsAppMediaCacheFix) {
  Object.defineProperty(window, "__toyserWhatsAppMediaCacheFix", {
    configurable: false,
    value: true,
  });

  const MEDIA_CACHE_URL = "_media_cache_v2_";
  const { put, match } = Cache.prototype;

  const isMediaEntry = request =>
    String(
      typeof request == "string" ? request : (request?.url ?? "")
    ).includes(MEDIA_CACHE_URL);

  const isEmpty = async response => {
    const reader = response.clone().body?.getReader();
    if (!reader) {
      return true;
    }
    const { done, value } = await reader.read();
    reader.cancel().catch(() => {});
    return done || !value?.byteLength;
  };

  Object.defineProperty(Cache.prototype, "put", {
    configurable: true,
    writable: true,
    async value(request, response) {
      if (isMediaEntry(request) && response && (await isEmpty(response))) {
        return undefined;
      }
      return put.call(this, request, response);
    },
  });

  Object.defineProperty(Cache.prototype, "match", {
    configurable: true,
    writable: true,
    async value(request, options) {
      const response = await match.call(this, request, options);
      if (response && isMediaEntry(request) && (await isEmpty(response))) {
        await this.delete(request, options).catch(() => {});
        return undefined;
      }
      return response;
    },
  });
}
