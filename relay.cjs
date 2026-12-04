// 内录中继：游戏 -> 本进程 -> 远程服务器
//
// 目的：让"内录（动画）"不再依赖服务器是否下发 movie_upload。
//  1) 转发一切到上游服务器；
//  2) 在 pc.common 响应里补一条 movie_upload（指回本进程），客户端因此总能拿到上传地址；
//  3) /movie/* 与 /movie-upload/* 由本进程本地实现，视频直接落到本地目录；
//  4) music.movieinfo 本地直接答成功，不依赖上游；
//  5) 全程写日志，上游原始响应也留一份，便于确认服务器到底支不支持。
//
// 仅用 Node 内置模块，无第三方依赖。

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const os = require("os");

const CONFIG_PATH = path.join(__dirname, "config.json");
const config = JSON.parse(
  fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, "")
);

const LISTEN_HOST = config.listen_host || "127.0.0.1";
const LISTEN_PORTS = Array.isArray(config.listen_ports)
  ? config.listen_ports.map(Number).filter(Boolean)
  : [Number(config.listen_port || 573)];
const MOVIE_BASE = config.movie_base || `http://${LISTEN_HOST}:${LISTEN_PORTS[0]}/`;
const VIDEO_DIR = path.resolve(__dirname, config.video_dir || "Videos");
const LOG_FILE = path.join(__dirname, "relay.log");
const RAW_DIR = path.join(__dirname, "upstream-raw");

// 上游可以是 "host:port" 或带 http:// 的完整地址
const upstreamUrl = new URL(
  /^https?:\/\//.test(config.upstream) ? config.upstream : `http://${config.upstream}`
);
const upstreamLib = upstreamUrl.protocol === "https:" ? https : http;

// 本地接收端（010-record-api）；留空则由本进程自己收片
const RECORD_API = config.record_api
  ? {
      host: String(config.record_api),
      hostname: String(config.record_api).split(":")[0],
      port: Number(String(config.record_api).split(":")[1] || 80),
    }
  : null;

fs.mkdirSync(VIDEO_DIR, { recursive: true });
if (config.keep_upstream_raw) fs.mkdirSync(RAW_DIR, { recursive: true });

let sessionInfo = {}; // session -> 上传时需要的元数据

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}`;
  console.log(line);
  fs.appendFile(LOG_FILE, line + "\n", () => {});
}

process.on("unhandledRejection", (e) => log(UNHANDLED-REJECTION ));
process.on("uncaughtException", (e) => log(UNCAUGHT ));

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": body.length });
  res.end(body);
}

function sendXmlSuccess(res, module) {
  const body = Buffer.from(`<response><${module} status="0"/></response>`);
  res.writeHead(200, { "Content-Type": "text/xml", "Content-Length": body.length });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

// 尽量把可能的压缩体还原成文本，识别不出就返回 null
function asText(buf, headers) {
  try {
    if (/gzip/i.test(headers["content-encoding"] || "")) return zlib.gunzipSync(buf).toString("utf8");
    if (/deflate/i.test(headers["content-encoding"] || "")) return zlib.inflateSync(buf).toString("utf8");
    const text = buf.toString("utf8");
    if (text.includes("<")) return text;
    // 可能是裸 deflate 的 xrpc 帧
    try {
      return zlib.inflateSync(buf).toString("utf8");
    } catch {
      try {
        return zlib.inflateRawSync(buf).toString("utf8");
      } catch {
        return null;
      }
    }
  } catch {
    return null;
  }
}

function safeDecode(buf) {
  try {
    return decodeURIComponent(buf.toString("utf8"));
  } catch {
    return "";
  }
}

// 在 pc.common 响应里插入 movie_upload / movie_agreement
function injectMovie(fields) {
  let text = fields.text;
  let changed = false;

  if (!text.includes("movie_agreement")) {
    text = text.replace(
      /(<IIDX\d+pc\b[^>]*>)/,
      `$1<movie_agreement version="1"/>`
    );
    changed = true;
  }
  if (text.includes("movie_upload")) {
    // 上游若已经给了地址，也强制改指本地，保证视频一定落在本机
    const rewritten = text.replace(
      /<movie_upload\b[^>]*\/>/,
      `<movie_upload url="${MOVIE_BASE}"/>`
    );
    if (rewritten !== text) {
      text = rewritten;
      changed = true;
    }
  } else {
    text = text.replace(
      /<\/(IIDX\d+pc)>/,
      `<movie_upload url="${MOVIE_BASE}"/></$1>`
    );
    changed = true;
  }
  return changed ? text : null;
}

// 把 services 响应里广播的服务器地址改回本机，否则客户端拿到上游地址就直接绕过中继
function forceLocalServices(text) {
  return text.replace(
    /url="(?:[a-z]+:\/\/)?([^"\/]+)/gi,
    (_m, _host) => `url="127.0.0.1:${LISTEN_PORTS[0]}`
  );
}

// 把 facility 响应里的国家码统一改成 JP（属性与元素两种写法都管）
function forceJapan(text) {
  return text
    .replace(/country="[^"]*"/g, 'country="JP"')
    .replace(/<country>[^<]*<\/country>/g, "<country>JP</country>");
}

function proxyToUpstream(req, res, body) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const headers = Object.assign({}, req.headers);
  headers.host = upstreamUrl.host;
  // 让上游回原文，方便重写；也让上游不必为压缩费心
  headers["x-compress"] = "none";
  delete headers["accept-encoding"];
  if (body.length) headers["content-length"] = body.length;
  else delete headers["content-length"];

  if (config.keep_upstream_raw) {
    const dump = [
      `${req.method} ${req.url}`,
      JSON.stringify(req.headers, null, 2),
      `body ${body.length} bytes`,
      body.subarray(0, 2048).toString("hex"),
    ].join("\n");
    fs.writeFileSync(path.join(RAW_DIR, `${stamp}_REQ.txt`), dump);
  }

  const options = {
    protocol: upstreamUrl.protocol,
    hostname: upstreamUrl.hostname,
    port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
    method: req.method,
    path: req.url,
    headers,
  };

  const upstreamReq = upstreamLib.request(options, (upstreamRes) => {
    const chunks = [];
    upstreamRes.on("data", (c) => chunks.push(c));
    upstreamRes.on("end", () => {
      let payload = Buffer.concat(chunks);
      const status = upstreamRes.statusCode || 0;
      const upHeaders = upstreamRes.headers;

      if (config.keep_upstream_raw) {
        fs.writeFileSync(path.join(RAW_DIR, `${stamp}_RESP.hdr.txt`), JSON.stringify(upHeaders, null, 2));
        fs.writeFileSync(path.join(RAW_DIR, `${stamp}_${req.method}_${status}.bin`), payload);
      }

      const outHeaders = Object.assign({}, upHeaders);
      delete outHeaders["content-encoding"];
      delete outHeaders["transfer-encoding"];

      const fields = asText(payload, upHeaders);
      let text = fields;
      let injected = false;
      let regionFixed = false;
      let servicesFixed = false;

      // 关键：services.get 会广播服务器地址，必须拦回本机，否则后续请求全部绕过中继
      if (text && config.force_local_services !== false && /<services\b/.test(text)) {
        const fixed = forceLocalServices(text);
        if (fixed !== text) {
          text = fixed;
          servicesFixed = true;
          log(`SERVICES-LOCAL -> ${req.method} ${req.url}`);
        }
      }

      // 地域：客户端靠 facility 响应里的国家码决定「動画」等日区功能是否开放，
      // 服务器若回 AX 之类，这里统一改成 JP，免得每个 dll 都要打地域补丁。
      if (text && config.force_region_jp !== false && /<facility\b/.test(text)) {
        const fixed = forceJapan(text);
        if (fixed !== text) {
          text = fixed;
          regionFixed = true;
          log(`REGION-JP -> ${req.method} ${req.url}`);
        }
      }

      if (text && text.includes("<IIDX") && text.includes("pc ")) {
        const patched = injectMovie({ text });
        if (patched) {
          text = patched;
          injected = true;
          log(`INJECT movie_upload -> ${req.method} ${req.url}`);
        }
      }

      if (text && text !== fields) payload = Buffer.from(text);

      outHeaders["content-length"] = payload.length;
      log(`PROXY ${req.method} ${req.url} upstream=${status} bytes=${payload.length}${injected ? " injected" : ""}${regionFixed ? " region=JP" : ""}${servicesFixed ? " services=local" : ""}`);
      res.writeHead(status, outHeaders);
      res.end(payload);
    });
  });

  upstreamReq.on("error", (err) => {
    log(`PROXY-FAIL ${req.method} ${req.url} ${err.message}`);
    sendJson(res, 502, { status: 502, msg: `upstream error: ${err.message}` });
  });

  if (body.length) upstreamReq.write(body);
  upstreamReq.end();
}

// 客户端把 movie_upload 当"目录"用，却会把最后一级丢掉（给 .../movie/ 时会请求 /server/status），
// 所以这里把内录路径一律还原成接收端认识的 /movie/... 形式。
// 按后缀匹配，前面有没有 /movie、有没有别的前缀都无所谓。
function movieRouteFor(p) {
  if (p.endsWith("/server/status")) return "/movie/server/status";
  if (p.endsWith("/sessions/new")) return "/movie/sessions/new";

  const manage = p.match(/\/sessions\/([^/]+)\/videos\/([^/]+)\/([^/]+)$/);
  if (manage) return `/movie/sessions/${manage[1]}/videos/${manage[2]}/${manage[3]}`;

  const upload = p.match(/\/(movie-upload\/.+)$/);
  if (upload) return `/${upload[1]}`;

  return null;
}

function forwardToRecordApi(req, res, body, targetPath) {
  const headers = Object.assign({}, req.headers, {
    host: RECORD_API.host,
    "content-length": body.length,
  });
  const options = {
    hostname: RECORD_API.hostname,
    port: RECORD_API.port,
    method: req.method,
    path: targetPath,
    headers,
  };
  const r = http.request(options, (rr) => {
    const chunks = [];
    rr.on("data", (c) => chunks.push(c));
    rr.on("end", () => {
      const payload = Buffer.concat(chunks);
      log(`RECORD-API ${req.method} ${req.url} -> ${targetPath} status=${rr.statusCode} bytes=${payload.length}`);
      const h = Object.assign({}, rr.headers);
      delete h["transfer-encoding"];
      h["content-length"] = payload.length;
      res.writeHead(rr.statusCode || 502, h);
      res.end(payload);
    });
  });
  r.on("error", (err) => {
    log(`RECORD-API-FAIL ${req.method} ${targetPath} ${err.message}`);
    sendJson(res, 502, { status: 502, msg: `record-api error: ${err.message}` });
  });
  if (body.length) r.write(body);
  r.end();
}

const handleInner = async (req, res) => {
  const url = new URL(req.url, `http://${LISTEN_HOST}:${LISTEN_PORTS[0]}`);
  let p = url.pathname;
  const body = await readBody(req);

  // ---- 视频字节兜底：不管路径长什么样，只要是上传视频体就绝不转发给上游 ----
  const contentType = String(req.headers["content-type"] || "");
  if (req.method === "PUT" && (contentType.startsWith("video/") || p.includes("/movie-upload/"))) {
    const key = (p.split("/movie-upload/")[1] || p.split("/").pop() || "video").split("/")[0];
    log(`LOCAL-ONLY video ${req.method} ${p} key=${key}`);
    if (RECORD_API) return forwardToRecordApi(req, res, body, `/movie-upload/${key}`);
    return saveVideoLocally(res, key, body);
  }

  // ---- 内录相关的路径：优先交给接收端，没配接收端就自己实现 ----
  const moviePath = movieRouteFor(p);
  if (moviePath) {
    if (RECORD_API) return forwardToRecordApi(req, res, body, moviePath);
    p = moviePath; // 自己处理时统一成 /movie/... 形式
  }

  // ---- 内录：服务器侧状态 ----
  if (p.endsWith("/movie/server/status")) {
    log(`LOCAL ${req.method} ${p}`);
    return sendJson(res, 200, {});
  }

  // ---- 内录：开一个上传会话 ----
  if (p.endsWith("/movie/sessions/new")) {
    log(`LOCAL ${req.method} ${p} ${body.toString("utf8").slice(0, 300)}`);
    return sendJson(res, 200, { status: "200", session: "local" });
  }

  // ---- 内录：begin-upload / end-upload ----
  const manage = p.match(/\/movie\/sessions\/([^/]+)\/videos\/([^/]+)\/([^/]+)/);
  if (manage) {
    const sid = manage[1];
    const op = manage[3];
    if (op === "begin-upload") {
      sessionInfo[sid] = safeDecode(body);
      log(`LOCAL begin-upload sid=${sid} ${(sessionInfo[sid] || "").slice(0, 400)}`);
      // 给绝对地址，避免客户端按别的基址解析
      return sendJson(res, 200, {
        status: "200",
        url: `http://${LISTEN_HOST}:${LISTEN_PORTS[0]}/movie-upload/${sid}`,
      });
    }
    if (op === "end-upload") {
      log(`LOCAL end-upload sid=${sid}`);
      return sendJson(res, 200, { status: "200", session: "local" });
    }
    log(`LOCAL unknown op ${op}`);
    return sendJson(res, 200, { status: "200" });
  }

  // ---- 内录：真正收视频（没配接收端时自己存） ----
  const upload = p.match(/\/movie-upload\/(.+)$/);
  if (upload) {
    return saveVideoLocally(res, safeDecode(upload[1].split("/").pop()), body);
  }

  // ---- xrpc 音乐影片信息：本地答成功，不让上游缺失拖住上传 ----
  const reqText = body.length ? asText(body, req.headers) || body.toString("latin1") : "";
  if (p.includes("movieinfo") || reqText.includes("movieinfo")) {
    log(`LOCAL movieinfo ${req.method} ${p}`);
    return sendXmlSuccess(res, "IIDX34music");
  }

  // ---- 兜底：任何漏网的内录路径也在本地答掉，绝不进上游 ----
  if (config.local_only_movie !== false && /\/(movie|sessions)(\/|$)/.test(p)) {
    log(`LOCAL-ONLY unhandled movie path ${req.method} ${p}`);
    return sendJson(res, 200, { status: "200", session: "local" });
  }

  // ---- 其余全部转发 ----
  proxyToUpstream(req, res, body);
};

// 单个请求出错只影响它自己，不打死进程
const handle = (req, res) => {
  handleInner(req, res).catch((err) => {
    const first = err && err.stack ? err.stack.split("\n")[0] : String(err);
    log(`ERROR ${req.method} ${req.url} ${first}`);
    try {
      if (!res.headersSent) sendJson(res, 500, { status: "500" });
    } catch (e) {
      /* 连接已断就忽略 */
    }
  });
};

// 没配接收端时，自己把视频落到 VIDEO_DIR
function saveVideoLocally(res, rawKey, body) {
  const meta = sessionInfo[rawKey] || "";
  let musicId = "";
  let md5 = "";
  try {
    const json = JSON.parse(meta);
    // 客户端字段是 lowerCamel（musicId / md5sum），兼容大写写法
    const mid = json.musicId === undefined ? json.MusicId : json.musicId;
    const hash = json.md5sum || json.MD5Sum || json.md5;
    musicId = mid === undefined || mid === null ? "" : String(mid);
    md5 = String(hash || "").slice(0, 10);
  } catch {
    // 元数据缺失就退回用会话键
  }

  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const tail = [musicId || "na", md5 || String(rawKey || "video").replace(/[^\w-]/g, "_")].join("-");
  const name = `${stamp}-${tail}.mp4`;

  // 直接写在自身目录下的 Videos\（这个目录一定有写权限）
  const target = path.join(VIDEO_DIR, name);
  const part = `${target}.part`; // 先写临时文件再改名，断电不留半截 .mp4
  try {
    fs.mkdirSync(VIDEO_DIR, { recursive: true });
    fs.writeFileSync(part, body);
    fs.renameSync(part, target);
    log(`SAVE ${target} bytes=${body.length} meta=${meta.slice(0, 200)}`);
    return sendJson(res, 200, { status: "200" });
  } catch (err) {
    log(`SAVE-FAIL ${err && err.code} ${err && err.message}`);
    return sendJson(res, 500, { status: "500" });
  }
}

let bound = 0;
for (const port of LISTEN_PORTS) {
  const srv = http.createServer(handle);
  srv.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`\n  Port ${port} is already in use. Close it or change listen_ports in config.json.\n`);
      process.exit(1);
    }
    throw err;
  });
  srv.listen(port, LISTEN_HOST, () => {
    log(`relay listening on http://${LISTEN_HOST}:${port}  upstream=${upstreamUrl.href}`);
    bound++;
    if (bound === LISTEN_PORTS.length) {
      console.log("");
      console.log("=============================================");
      console.log("  READY - you can start the game now.");
      console.log(`  Use this in spice2x: http://${LISTEN_HOST}:${port}`);
      console.log(`  Videos: ${VIDEO_DIR}`);
      console.log("=============================================");
      console.log("");
    }
  });
}

log(`videos -> ${VIDEO_DIR}`);
