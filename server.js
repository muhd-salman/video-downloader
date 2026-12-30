const express = require("express");
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const app = express();
app.use(express.json());
app.use(express.static("public"));

const jobs = new Map();
const clients = new Map();

function sendEvent(jobId, data) {
  const res = clients.get(jobId);
  if (res) {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
}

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

app.post("/api/download", (req, res) => {
  const {
    url,
    name = "video",
    referer = "https://fast.wistia.net/",
  } = req.body;

  if (!url || !/^https?:\/\//i.test(url)) {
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
    log: "",
  };
  jobs.set(id, state);

  const args = [
    "--newline",
    "-f",
    "bv*+ba/b",
    "--merge-output-format",
    "mp4",
    "--remux-video",
    "mp4",
    "--referer",
    referer,
    url,
    "-o",
    outPath,
  ];

  const proc = spawn("yt-dlp", args);

  const handleOutput = (chunk) => {
    const text = chunk.toString();
    state.log = (state.log + text).slice(-2000);

    // yt-dlp progress line parse: [download]  42.3% of ~120.00MiB at 3.45MiB/s ETA 00:21
    const pctMatch = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    const speedMatch = text.match(/at\s+([^\s]+\/s)/);
    const etaMatch = text.match(/ETA\s+([\d:]+)/);

    if (pctMatch) {
      state.percent = parseFloat(pctMatch[1]);
      state.status = "downloading";
    }
    if (speedMatch) state.speed = speedMatch[1];
    if (etaMatch) state.eta = etaMatch[1];
    if (/\[Merger\]|\[Remuxer\]|Merging formats/i.test(text)) {
      state.status = "merging";
      state.percent = 99;
    }

    sendEvent(id, state);
  };

  proc.stdout.on("data", handleOutput);
  proc.stderr.on("data", handleOutput);

  proc.on("error", (err) => {
    state.status = "error";
    state.log += `\nSpawn error: ${err.message}`;
    sendEvent(id, state);
  });

  proc.on("close", (code) => {
    state.status = code === 0 ? "done" : "error";
    if (code === 0) {
      state.percent = 100;
      state.eta = "00:00";
    }
    sendEvent(id, state);
  });

  res.json({ id, name: safeName });
});

app.listen(3000, () => {
  console.log("Local batch downloader running at http://localhost:3000");
});
