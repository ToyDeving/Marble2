/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Toyser: downloads the video of a page with yt-dlp. The button is drawn
 * below the Picture-in-Picture toggle (see PictureInPictureToggleChild);
 * clicking it opens a menu to pick the quality or audio only.
 *
 * yt-dlp.exe, and ffmpeg when needed (anything but 360p video), are
 * downloaded from GitHub the first time they're used and kept in the
 * profile. Files are saved to the Downloads folder.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
});

const YTDLP_URL =
  "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
const FFMPEG_URL =
  "https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip";
// yt-dlp has to keep up with sites changing, so update it now and then.
const YTDLP_UPDATE_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

// Menu choices, top to bottom. height: null means the best available.
const CHOICES = [
  { id: "best", l10n: "toyser-video-download-best", height: null },
  { id: "1080", l10n: "toyser-video-download-1080", height: 1080 },
  { id: "720", l10n: "toyser-video-download-720", height: 720 },
  { id: "480", l10n: "toyser-video-download-480", height: 480 },
  { id: "360", l10n: "toyser-video-download-360", height: 360 },
  { separator: true },
  { id: "audio", l10n: "toyser-video-download-audio", audio: true },
];

function toolsDir() {
  return PathUtils.join(PathUtils.localProfileDir, "toyser-tools");
}

export const ToyserVideoDownload = {
  _toolsPromise: {},
  _ytdlpChecked: false,
  _alertCount: 0,

  showMenu(browser, data) {
    const win = browser.documentGlobal ?? browser.ownerGlobal;
    const doc = win.document;
    win.MozXULElement.insertFTLIfNeeded("browser/toyserVideoDownload.ftl");

    doc.getElementById("toyser-video-download-menu")?.remove();
    const popup = doc.createXULElement("menupopup");
    popup.id = "toyser-video-download-menu";
    const header = doc.createXULElement("menuitem");
    header.setAttribute("disabled", "true");
    doc.l10n.setAttributes(header, "toyser-video-download-header");
    popup.append(header, doc.createXULElement("menuseparator"));
    for (const choice of CHOICES) {
      if (choice.separator) {
        popup.append(doc.createXULElement("menuseparator"));
        continue;
      }
      const item = doc.createXULElement("menuitem");
      doc.l10n.setAttributes(item, choice.l10n);
      item.addEventListener("command", () => {
        this.download(win, data.pageURL, choice).catch(console.error);
      });
      popup.append(item);
    }
    popup.addEventListener("popuphidden", () => popup.remove(), {
      once: true,
    });
    doc.getElementById("mainPopupSet").append(popup);
    popup.openPopupAtScreen(
      data.screenXDevPx / win.devicePixelRatio,
      data.screenYDevPx / win.devicePixelRatio,
      true
    );
  },

  async download(win, pageURL, choice) {
    // One notification per download, updated as it goes.
    const key = ++this._alertCount;
    if (!/^https?:/i.test(pageURL)) {
      await this._notify(win, key, "toyser-video-download-unsupported");
      return;
    }
    const needsFfmpeg = choice.audio || choice.height != 360;
    await this._notify(win, key, "toyser-video-download-preparing");

    let ytdlp, ffmpegDir;
    try {
      ytdlp = await this._ensureYtDlp();
      if (needsFfmpeg) {
        ffmpegDir = await this._ensureFfmpeg(win, key);
      }
    } catch (ex) {
      console.error("Toyser: couldn't get yt-dlp/ffmpeg", ex);
      await this._notify(win, key, "toyser-video-download-tools-failed");
      return;
    }

    const outDir = await lazy.Downloads.getPreferredDownloadsDirectory();
    const args = [
      "--no-playlist",
      "--newline",
      "--encoding",
      "utf-8",
      "--no-simulate",
      "--print",
      "before_dl:TITLE %(title)s",
      "--print",
      "after_move:FILE %(filepath)s",
      "-P",
      outDir,
      "-o",
      // The resolution is in the name so other qualities of the same video
      // aren't taken for "already downloaded".
      choice.audio ? "%(title).150B.%(ext)s" : "%(title).150B (%(height)sp).%(ext)s",
    ];
    if (ffmpegDir) {
      args.push("--ffmpeg-location", ffmpegDir);
    }
    if (choice.audio) {
      args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
    } else if (!needsFfmpeg) {
      // 360p without ffmpeg: a single file that has video and sound.
      args.push("-f", "b[height<=360]/b");
    } else {
      const sort = ["vcodec:h264", "acodec:aac"];
      if (choice.height) {
        sort.unshift(`res:${choice.height}`);
      }
      args.push(
        "-f",
        "bv*+ba/b",
        "-S",
        sort.join(","),
        "--merge-output-format",
        "mp4"
      );
    }
    args.push("--", pageURL);

    let title = "";
    let file = "";
    let errorLines = [];
    let proc;
    try {
      proc = await lazy.Subprocess.call({
        command: ytdlp,
        arguments: args,
        stderr: "stdout",
        environment: { PYTHONIOENCODING: "utf-8" },
        environmentAppend: true,
      });
      let pending = "";
      let line;
      while ((line = await proc.stdout.readString())) {
        pending += line;
        let lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (let l of lines) {
          if (l.startsWith("TITLE ")) {
            title = l.slice(6);
            await this._notify(win, key, "toyser-video-download-started", {
              title,
            });
          } else if (l.startsWith("FILE ")) {
            file = l.slice(5);
          } else if (l.startsWith("ERROR")) {
            errorLines.push(l);
          }
        }
      }
      const { exitCode } = await proc.wait();
      if (exitCode != 0 || !file) {
        throw new Error(errorLines.join("\n") || `yt-dlp exit ${exitCode}`);
      }
    } catch (ex) {
      console.error("Toyser: video download failed", ex);
      await this._notify(win, key, "toyser-video-download-failed", {
        title: title || pageURL,
      });
      return;
    }

    await this._notify(
      win,
      key,
      "toyser-video-download-done",
      { title: title || PathUtils.filename(file) },
      () => {
        try {
          new lazy.FileUtils.File(file).reveal();
        } catch (ex) {
          console.error(ex);
        }
      }
    );
  },

  /** Returns the path of yt-dlp.exe, downloading or updating it if needed. */
  _ensureYtDlp() {
    this._toolsPromise.ytdlp ??= (async () => {
      const dir = toolsDir();
      await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      const exe = PathUtils.join(dir, "yt-dlp.exe");
      if (!(await IOUtils.exists(exe))) {
        await this._fetchToFile(YTDLP_URL, exe);
      } else if (!this._ytdlpChecked) {
        const { lastModified } = await IOUtils.stat(exe);
        if (Date.now() - lastModified > YTDLP_UPDATE_INTERVAL_MS) {
          try {
            const proc = await lazy.Subprocess.call({
              command: exe,
              arguments: ["-U"],
              stderr: "stdout",
            });
            while (await proc.stdout.readString()) {
              // Drain the output so it doesn't block.
            }
            await proc.wait();
            await IOUtils.setModificationTime(exe);
          } catch (ex) {
            console.warn("Toyser: yt-dlp update failed", ex);
          }
        }
      }
      this._ytdlpChecked = true;
      return exe;
    })();
    // Let a failed attempt be retried next time.
    this._toolsPromise.ytdlp.catch(() => delete this._toolsPromise.ytdlp);
    return this._toolsPromise.ytdlp;
  },

  /** Returns the folder holding ffmpeg.exe, downloading it if needed. */
  _ensureFfmpeg(win, key) {
    this._toolsPromise.ffmpeg ??= (async () => {
      const dir = toolsDir();
      const exe = PathUtils.join(dir, "ffmpeg.exe");
      if (await IOUtils.exists(exe)) {
        return dir;
      }
      await this._notify(win, key, "toyser-video-download-getting-ffmpeg");
      const zipPath = PathUtils.join(dir, "ffmpeg.zip");
      await this._fetchToFile(FFMPEG_URL, zipPath);
      const zipReader = Cc["@mozilla.org/libjar/zip-reader;1"].createInstance(
        Ci.nsIZipReader
      );
      zipReader.open(new lazy.FileUtils.File(zipPath));
      try {
        for (const name of ["ffmpeg.exe", "ffprobe.exe"]) {
          const entries = zipReader.findEntries(`*/bin/${name}`);
          if (!entries.hasMore()) {
            throw new Error(`${name} is not in the ffmpeg download`);
          }
          const target = PathUtils.join(dir, name);
          zipReader.extract(
            entries.getNext(),
            new lazy.FileUtils.File(`${target}.part`)
          );
          await IOUtils.move(`${target}.part`, target);
        }
      } finally {
        zipReader.close();
        await IOUtils.remove(zipPath, { ignoreAbsent: true });
      }
      return dir;
    })();
    this._toolsPromise.ffmpeg.catch(() => delete this._toolsPromise.ffmpeg);
    return this._toolsPromise.ffmpeg;
  },

  /** Saves a URL to a file without showing it in the downloads list. */
  async _fetchToFile(url, path) {
    const part = `${path}.part`;
    const download = await lazy.Downloads.createDownload({
      source: url,
      target: part,
    });
    try {
      await download.start();
    } catch (ex) {
      // Rarely downloaded files are held back by the download check; these
      // come from the yt-dlp project's own releases.
      if (!ex.becauseBlockedByReputationCheck) {
        throw ex;
      }
      await download.unblock();
      await download.whenSucceeded();
    }
    await IOUtils.move(part, path);
  },

  async _notify(win, key, l10nId, args, onClick) {
    try {
      const [title, text] = await win.document.l10n.formatValues([
        { id: "toyser-video-download-title" },
        { id: l10nId, args },
      ]);
      const alert = Cc["@mozilla.org/alert-notification;1"].createInstance(
        Ci.nsIAlertNotification
      );
      alert.init(
        `toyser-video-download-${key}`,
        "chrome://branding/content/icon64.png",
        title,
        text,
        !!onClick
      );
      const listener = onClick
        ? {
            observe(subject, topic) {
              if (topic == "alertclickcallback") {
                onClick();
              }
            },
          }
        : null;
      Cc["@mozilla.org/alerts-service;1"]
        .getService(Ci.nsIAlertsService)
        .showAlert(alert, listener);
    } catch (ex) {
      console.warn("Toyser: couldn't show notification", ex);
    }
  },
};
