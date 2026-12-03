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
  DownloadError: "resource://gre/modules/DownloadCore.sys.mjs",
  DownloadHistory: "resource://gre/modules/DownloadHistory.sys.mjs",
  DownloadPaths: "resource://gre/modules/DownloadPaths.sys.mjs",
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
        this.download(win, data.pageURL, choice, data.title).catch(
          console.error
        );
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

  async download(win, pageURL, choice, pageTitle = "") {
    // One notification per download, updated as it goes.
    const key = ++this._alertCount;
    if (!/^https?:/i.test(pageURL)) {
      await this._notify(win, key, "toyser-video-download-unsupported");
      return;
    }
    const needsFfmpeg = choice.audio || choice.height != 360;
    const outDir = await lazy.Downloads.getPreferredDownloadsDirectory();
    const fileNameFor = title =>
      lazy.DownloadPaths.sanitize(
        choice.audio
          ? `${title}.mp3`
          : `${title}${choice.height ? ` (${choice.height}p)` : ""}.mp4`
      );

    // Show it in the downloads panel right away. yt-dlp does the actual
    // work, so the entry is kept up to date by hand from its output.
    const entry = await lazy.Downloads.createDownload({
      source: { url: pageURL },
      target: PathUtils.join(outDir, fileNameFor(pageTitle || "video")),
      contentType: choice.audio ? "audio/mpeg" : "video/mp4",
    });
    entry.startTime = new Date();
    entry.stopped = false;
    entry.hasProgress = false;
    let proc = null;
    let canceled = false;
    entry.cancel = async () => {
      canceled = true;
      proc?.kill();
      entry.canceled = true;
      entry.stopped = true;
      entry._notifyChange();
    };
    // "Retry" in the panel: start over as a new download.
    entry.start = async () => {
      const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
      await list.remove(entry);
      this.download(win, pageURL, choice, pageTitle).catch(console.error);
    };
    const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
    await list.add(entry);

    const fail = message => {
      entry.stopped = true;
      entry.error = new lazy.DownloadError({ message });
      entry._notifyChange();
    };

    let ytdlp, ffmpegDir;
    try {
      ytdlp = await this._ensureYtDlp();
      if (needsFfmpeg) {
        ffmpegDir = await this._ensureFfmpeg(win, key);
      }
    } catch (ex) {
      console.error("Toyser: couldn't get yt-dlp/ffmpeg", ex);
      fail(String(ex));
      await this._notify(win, key, "toyser-video-download-tools-failed");
      return;
    }
    if (canceled) {
      return;
    }

    const args = [
      "--no-playlist",
      "--newline",
      "--encoding",
      "utf-8",
      "--no-simulate",
      "--progress",
      "--progress-template",
      "download:PROGRESS %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s",
      "--print",
      "before_dl:TITLE %(title)s",
      "--print",
      "after_move:FILE %(filepath)s",
      "-P",
      outDir,
      "-o",
      // The resolution is in the name so other qualities of the same video
      // aren't taken for "already downloaded".
      choice.audio
        ? "%(title).150B.%(ext)s"
        : "%(title).150B (%(height)sp).%(ext)s",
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

    let file = "";
    let errorLines = [];
    const number = text => {
      const value = parseFloat(text);
      return Number.isFinite(value) ? value : 0;
    };
    try {
      proc = await lazy.Subprocess.call({
        command: ytdlp,
        arguments: args,
        stderr: "stdout",
        environment: { PYTHONIOENCODING: "utf-8" },
        environmentAppend: true,
      });
      let pending = "";
      let chunk;
      while ((chunk = await proc.stdout.readString())) {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (const line of lines) {
          if (line.startsWith("PROGRESS ")) {
            const [done, total, estimate, speed] = line.slice(9).split(" ");
            const size = number(total) || number(estimate);
            entry.currentBytes = number(done);
            entry.totalBytes = size;
            entry.hasProgress = size > 0;
            entry.progress = size
              ? Math.min(100, Math.floor((entry.currentBytes / size) * 100))
              : 0;
            entry.speed = number(speed);
            entry._notifyChange();
          } else if (line.startsWith("TITLE ")) {
            entry.target.path = PathUtils.join(
              outDir,
              fileNameFor(line.slice(6))
            );
            entry._notifyChange();
          } else if (line.startsWith("FILE ")) {
            file = line.slice(5);
          } else if (line.startsWith("ERROR")) {
            errorLines.push(line);
          }
        }
      }
      const { exitCode } = await proc.wait();
      if (canceled) {
        return;
      }
      if (exitCode != 0 || !file) {
        throw new Error(errorLines.join("\n") || `yt-dlp exit ${exitCode}`);
      }
    } catch (ex) {
      if (canceled) {
        return;
      }
      console.error("Toyser: video download failed", ex);
      fail(ex.message);
      return;
    }

    entry.target.path = file;
    await entry.target.refresh();
    entry.currentBytes = entry.totalBytes = entry.target.size || 0;
    entry.hasProgress = true;
    entry.progress = 100;
    entry.speed = 0;
    entry.succeeded = true;
    entry.stopped = true;
    entry.endTime = Date.now();
    entry._notifyChange();
    lazy.DownloadHistory.addDownloadToHistory(entry)
      .then(() => lazy.DownloadHistory.updateMetaData(entry))
      .catch(console.error);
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
