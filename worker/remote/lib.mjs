/**
 * Cloudflare에 올리는 시험용 Worker(timetable-api)와 D1(timetable-test)을 다루는 공통 코드.
 * 가짜 데이터만 넣는다. 운영 DB·운영 서버·도메인과 이어지지 않는다. 먼저 wrangler login이 되어 있어야 한다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BROWSER_UA } from "../compare/lib/call.mjs";

export const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OUT_DIR = path.join(WORKER_DIR, "compare/.out"); // git에 올리지 않는 폴더
// 위치가 다른 시험 묶음을 하나 더 올릴 때 REMOTE_SET=usw처럼 준다. Worker·D1 이름과 설정·주소 파일에 "-usw"가 붙는다.
const SET = process.env.REMOTE_SET ? `-${process.env.REMOTE_SET}` : "";
export const WORKER_NAME = `timetable-api${SET}`;
export const CONFIG = path.join(OUT_DIR, `remote${SET}.json`);
export const SECRETS = path.join(OUT_DIR, "remote-secrets.json");
const URL_FILE = path.join(OUT_DIR, `remote-url${SET}.txt`);
export const DB_NAME = `timetable-test${SET}`;
export const WRANGLER = path.join(WORKER_DIR, "node_modules/.bin/wrangler");

export const wrangler = (args) => execFileSync(WRANGLER, args, { cwd: WORKER_DIR, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const jsonOf = (out) => JSON.parse(out.slice(out.indexOf("["), out.lastIndexOf("]") + 1));

export const findDb = () => jsonOf(wrangler(["d1", "list", "--json"])).find((db) => db.name === DB_NAME)?.uuid;
/** 올린 D1에 문장 하나를 돌린다. { results, meta } */
export const remoteSql = (sql) => jsonOf(wrangler(["d1", "execute", DB_NAME, "--remote", "--yes", "--json", "-c", CONFIG, "--command", sql]))[0];
/** 문장 여러 개를 한 번에 돌려 줄 목록만 받는다(compare/lib/servers.mjs의 queryD1과 같은 모양). */
export const remoteRows = (statements) => jsonOf(wrangler(["d1", "execute", DB_NAME, "--remote", "--yes", "--json", "-c", CONFIG, "--command", statements.join("; ")])).map((result) => result.results);
export const remoteFile = (file) => wrangler(["d1", "execute", DB_NAME, "--remote", "--yes", "-c", CONFIG, "--file", file]);

export const secrets = () => JSON.parse(fs.readFileSync(SECRETS, "utf8"));
/** 요청을 보낼 주소. REMOTE_BASE로 바꿀 수 있다(예: 도메인에 연결한 주소 https://timetable2.com). */
export const baseUrl = () => process.env.REMOTE_BASE || fs.readFileSync(URL_FILE, "utf8").trim();
export const saveUrl = (url) => fs.writeFileSync(URL_FILE, url);

const agent = new https.Agent({ keepAlive: true, maxSockets: 32 });
/**
 * 올린 Worker에 요청 하나를 보낸다. 손님 IP 헤더는 넣지 않는다(CF-Connecting-IP를 손님이 보내면 Cloudflare가 403으로 막는다).
 * @returns {Promise<{ status: number, headers: Record<string,string>, text: string, json: any, ms: number }>}
 */
export const callRemote = ({ method = "GET", path: pathname, body, headers = {} }) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const started = performance.now();
  const req = https.request(baseUrl() + pathname, {
    method, agent,
    headers: { "user-agent": BROWSER_UA, ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}), ...headers },
  }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let json;
      if ((res.headers["content-type"] || "").includes("application/json")) try { json = JSON.parse(text); } catch { /* 글자로 본다 */ }
      resolve({ status: res.statusCode, headers: res.headers, text, json, ms: performance.now() - started });
    });
  });
  req.on("error", reject);
  if (payload) req.write(payload);
  req.end();
});
