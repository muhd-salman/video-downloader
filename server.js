const express = require("express");
const { spawn, execFile } = require("child_process");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const app = express();
app.use(express.json());

// Chrome / Brave extension bridge CORS support
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.static(path.join(__dirname, "public")));

const jobs = new Map();
const clients = new Map();

function sendEvent(jobId, data) {
  const res = clients.get(jobId);
  if (res) {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
}

function isValidHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

// 1) Probe available qualities from .m3u8 / stream
app.post("/api/formats", (req, res) => {
  const { url, referer = "https://fast.wistia.net/" } = req.body || {};
  if (!isValidHttpUrl(url)) {
    return res.status(400).json({ error: "Valid http/https URL dein." });
  }

  execFile(
    "yt-dlp",
    ["-J", "--no-warnings", "--referer", referer, url],
    { maxBuffer: 25 * 1024 * 1024, timeout: 25000 },
    (err, stdout, stderr) => {
      if (err) {
        return res.status(500).json({
          error: (stderr || err.message || "yt-dlp probe failed")
            .trim()
            .slice(-220),
        });
      }

      try {
        const info = JSON.parse(stdout);
        const heights = new Set();

        const collect = (arr = []) => {
          for (const f of arr) {
            if (f && f.height && f.vcodec !== "none") {
              heights.add(Number(f.height));
            }
          }
        };

        collect(info.formats);
        if (Array.isArray(info.entries)) {
          for (const entry of info.entries) collect(entry.formats);
        }

        const formats = [
          { label: "Best Auto (Audio + Video)", value: "bv*+ba/b" },
          ...[...heights]
            .filter((h) => Number.isFinite(h) && h > 0)
            .sort((a, b) => b - a)
            .map((h) => ({
              label: `${h}p (with fallback)`,
              value: `bv*[height<=${h}]+ba/b[height<=${h}]/best[height<=${h}]/best`,
            })),
        ];

        res.json({ title: info.title || "video", formats });
      } catch (e) {
        res.status(500).json({ error: `JSON parse error: ${e.message}` });
      }
    },
  );
});

// 2) SSE stream for live slider, speed, ETA & status
app.get("/api/events/:id", (req, res) => {
  const { id } = req.params;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  clients.set(id, res);
  if (jobs.has(id)) {
    res.write(`data: ${JSON.stringify(jobs.get(id))}\n\n`);
  }

  req.on("close", () => clients.delete(id));
});

// 3) Start a download job
app.post("/api/download", (req, res) => {
  const {
    url,
    name = "video",
    referer = "https://fast.wistia.net/",
    quality = "bv*+ba/b",
    reencode = false,
  } = req.body || {};

  if (!isValidHttpUrl(url)) {
    return res.status(400).json({ error: "Valid http/https URL dein." });
  }

  const id = crypto.randomUUID();
  const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "_") || "video";
  const outPath = path.join(os.homedir(), "Downloads", `${safeName}.mp4`);

  const state = {
    id,
    name: safeName,
    percent: 0,
    speed: "",
    eta: "",
    status: "starting",
    outPath,
    error: "",
  };
  jobs.set(id, state);

  const args = [
    "--newline",
    "-f",
    quality,
    "--merge-output-format",
    "mp4",
    "--referer",
    referer,
  ];

  if (reencode) {
    args.push(
      "--postprocessor-args",
      "ffmpeg:-c:v libx264 -c:a aac -movflags +faststart",
    );
  } else {
    args.push("--remux-video", "mp4");
  }

  args.push(url, "-o", outPath);

  const proc = spawn("yt-dlp", args);

  const handleOutput = (chunk) => {
    const text = chunk.toString();

    const pctMatch = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    const speedMatch = text.match(/at\s+([^\s]+\/s)/);
    const etaMatch = text.match(/ETA\s+([\d:]+)/);

    if (pctMatch) {
      state.percent = parseFloat(pctMatch[1]);
      state.status = "downloading";
    }
    if (speedMatch) state.speed = speedMatch[1];
    if (etaMatch) state.eta = etaMatch[1];

    if (/\[Merger\]|\[Remuxer\]|Merging formats|Fixing MP4/i.test(text)) {
      state.status = "merging";
      state.percent = Math.max(state.percent, 99);
    }

    sendEvent(id, state);
  };

  proc.stdout.on("data", handleOutput);
  proc.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    handleOutput(chunk);
    if (/ERROR:/i.test(text)) {
      state.error = text.trim().slice(-240);
    }
  });

  proc.on("error", (err) => {
    state.status = "error";
    state.error = err.message;
    sendEvent(id, state);
  });

  proc.on("close", (code) => {
    if (code === 0) {
      state.status = "done";
      state.percent = 100;
      state.eta = "00:00";
    } else {
      state.status = "error";
      if (!state.error) state.error = `yt-dlp exited with code ${code}`;
    }
    sendEvent(id, state);
  });

  res.json({ id, name: safeName, outPath });
});

const PORT = 3000;
app.listen(PORT, "127.0.0.1", () => {
  console.log(`Local batch downloader running at http://127.0.0.1:${PORT}`);
});
