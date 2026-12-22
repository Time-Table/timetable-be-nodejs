/**
 * 비교에 쓰는 세 프로그램을 띄운다: 로컬 Mongo(복제 세트) · 기존 서버(app.js) · Worker(wrangler dev).
 * 전부 이 컴퓨터 안에서만 돈다. 운영 서버·운영 DB에는 요청을 보내지 않는다.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const BE_DIR = path.resolve(WORKER_DIR, "..");
// 기존 서버를 다른 작업 폴더의 코드로 띄울 때 쓴다(예: 기존 서버를 고친 브랜치). 없으면 이 저장소의 app.js.
export const LEGACY_DIR = process.env.LEGACY_DIR ? path.resolve(process.env.LEGACY_DIR) : BE_DIR;
export const TMP_DIR = path.join(os.tmpdir(), "timetable-compare");
export const PORTS = { mongo: 27717, legacy: 3712, worker: 8712 };
export const LEGACY = `http://127.0.0.1:${PORTS.legacy}`;
export const WORKER = `http://127.0.0.1:${PORTS.worker}`;
export const FE_ORIGIN = "http://localhost:3000";
// 로컬 검증용 관리자 값(2026-09-28 사람 지시로 고정, 운영과 무관). 토큰은 돌릴 때마다 새로 만든다.
export const ADMIN_PASSWORD = "0222";
export const ADMIN_TOKEN = crypto.randomBytes(24).toString("hex");

/** 기존 서버 폴더의 node_modules에서 불러온다(mongoose, 모델). */
export const beRequire = createRequire(path.join(BE_DIR, "package.json"));

const WRANGLER = path.join(WORKER_DIR, "node_modules/.bin/wrangler");
const WRANGLER_ENV = { ...process.env, WRANGLER_SEND_METRICS: "false" };

const children = [];
export const stopAll = () => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGTERM");
    } catch { /* 이미 끝남 */ }
  }
};
process.on("SIGINT", () => { stopAll(); process.exit(130); });
process.on("SIGTERM", () => { stopAll(); process.exit(143); });
process.on("exit", stopAll);

const isOpen = (port) => new Promise((resolve) => {
  const socket = net.connect(port, "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});

const waitForPort = async (port, label, tries = 120) => {
  for (let i = 0; i < tries; i += 1) {
    if (await isOpen(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label}: 포트 ${port}이 30초 안에 열리지 않았다. 로그: ${TMP_DIR}`);
};

const mustBeFree = async (port, label) => {
  if (await isOpen(port)) throw new Error(`${label}: 포트 ${port}을 다른 프로그램이 쓰고 있다. 끄고 다시 돌린다.`);
};

const start = (label, command, args, options) => {
  const log = fs.openSync(path.join(TMP_DIR, `${label}.log`), "w");
  const child = spawn(command, args, { stdio: ["ignore", log, log], ...options });
  children.push(child);
  child.on("exit", (code) => {
    if (children.includes(child)) console.error(`[비교] ${label}이(가) 중간에 끝났다(code ${code}). 로그: ${path.join(TMP_DIR, `${label}.log`)}`);
  });
  return child;
};

const findMongod = () => {
  if (process.env.MONGOD_BIN) return process.env.MONGOD_BIN;
  const dir = path.join(os.homedir(), ".cache/mongodb-binaries");
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith("mongod-")).sort() : [];
  if (found.length) return path.join(dir, found.at(-1));
  throw new Error("mongod 실행 파일을 찾지 못했다. MONGOD_BIN 환경변수로 경로를 준다.");
};

/** Mongo를 띄우고(이미 떠 있으면 그대로 쓴다) 이번 비교에 쓸 빈 DB의 주소를 돌려준다. */
export const startMongo = async (runId) => {
  fs.mkdirSync(path.join(TMP_DIR, "db"), { recursive: true });
  if (!(await isOpen(PORTS.mongo))) {
    start("mongod", findMongod(), [
      "--port", String(PORTS.mongo), "--dbpath", path.join(TMP_DIR, "db"), "--replSet", "rs0",
      "--bind_ip", "127.0.0.1", "--quiet",
    ]);
    await waitForPort(PORTS.mongo, "Mongo");
  }

  // 참여·저장이 트랜잭션을 쓰므로 한 대짜리 복제 세트로 만든다.
  const mongoose = beRequire("mongoose");
  const admin = await mongoose.createConnection(`mongodb://127.0.0.1:${PORTS.mongo}/admin?directConnection=true`).asPromise();
  try {
    await admin.db.admin().command({ replSetGetStatus: 1 });
  } catch (error) {
    if (error.codeName !== "NotYetInitialized") throw error;
    await admin.db.admin().command({ replSetInitiate: { _id: "rs0", members: [{ _id: 0, host: `127.0.0.1:${PORTS.mongo}` }] } });
  }
  for (let i = 0; i < 120; i += 1) {
    const status = await admin.db.admin().command({ replSetGetStatus: 1 }).catch(() => null);
    if (status?.myState === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // 지난 비교가 남긴 DB를 지운다.
  const { databases } = await admin.db.admin().listDatabases();
  for (const { name } of databases) {
    if (name.startsWith("cmp_")) await admin.useDb(name).dropDatabase();
  }
  await admin.close();
  return `mongodb://127.0.0.1:${PORTS.mongo}/cmp_${runId}?replicaSet=rs0`;
};

/**
 * 기존 서버(이 저장소의 app.js = 운영과 같은 코드)를 띄운다.
 * @param {Record<string,string>} [extraEnv] 덧붙일 환경변수. 쓰기 멈춤은 { WRITE_STOP: "1" }.
 */
export const startLegacy = async (mongoUrl, extraEnv = {}) => {
  await mustBeFree(PORTS.legacy, "기존 서버");
  start("legacy", process.execPath, ["app.js"], {
    cwd: LEGACY_DIR,
    env: {
      ...process.env,
      PORT: String(PORTS.legacy),
      DB_KEY: mongoUrl,
      CORS: FE_ORIGIN,
      SENTRY_INFO: "", // 로컬 오류가 운영 Sentry로 가지 않게 비운다.
      ADMIN_PASSWORD,
      ADMIN_TOKEN,
      ...extraEnv,
    },
  });
  await waitForPort(PORTS.legacy, "기존 서버");
};

/** 기존 서버만 끈다. 환경변수를 바꿔 다시 띄울 때 쓴다(운영에서는 CloudType에서 다시 배포하는 일). */
export const stopLegacy = async () => {
  const index = children.findIndex((child) => child.spawnargs.includes("app.js"));
  const [child] = children.splice(index, 1);
  const closed = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await closed;
};

const wrangler = (args) => {
  const result = spawnSync(WRANGLER, args, { cwd: WORKER_DIR, env: WRANGLER_ENV, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} 실패:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
};

let d1State = null;

/** 로컬 D1에 조회 문장들을 돌려 문장별 줄 목록을 받는다. */
export const queryD1 = (statements) => {
  const out = wrangler(["d1", "execute", "DB", "--local", "--persist-to", d1State, "--json", "--command", statements.join("; ")]);
  return JSON.parse(out.slice(out.indexOf("["))).map((result) => result.results);
};

const d1File = (file) => wrangler(["d1", "execute", "DB", "--local", "--persist-to", d1State, "--file", file, "--yes"]);

/** 표 구조만 있는 빈 로컬 D1을 만든다. 만든 폴더를 돌려준다. */
export const createD1 = (runId) => {
  for (const name of fs.readdirSync(TMP_DIR)) {
    if (name.startsWith("d1-")) fs.rmSync(path.join(TMP_DIR, name), { recursive: true, force: true });
  }
  d1State = path.join(TMP_DIR, `d1-${runId}`);
  d1File(path.join(WORKER_DIR, "migrations/0001_init.sql"));
  return d1State;
};

/** 빈 로컬 D1을 만들고 표 구조와 복사한 데이터를 넣은 뒤 Worker를 띄운다. */
export const startWorker = async (runId, seedSqlFile) => {
  createD1(runId);
  d1File(seedSqlFile);
  await runWorker();
};

/**
 * createD1으로 만든 D1에 이어 Worker를 띄운다.
 * @param {Record<string,string>} [extraVars] 덧붙일 환경변수. 쓰기 멈춤은 { WRITE_STOP: "1" }.
 */
export const runWorker = async (extraVars = {}) => {
  await mustBeFree(PORTS.worker, "Worker");
  start("worker", WRANGLER, [
    "dev", "--port", String(PORTS.worker), "--ip", "127.0.0.1", "--persist-to", d1State,
    "--var", `CORS:${FE_ORIGIN}`, "--var", `ADMIN_PASSWORD:${ADMIN_PASSWORD}`, "--var", `ADMIN_TOKEN:${ADMIN_TOKEN}`,
    "--var", `LEGACY_API:${LEGACY}`,
    ...Object.entries(extraVars).flatMap(([key, value]) => ["--var", `${key}:${value}`]),
    // 요청마다 D1에서 읽고 쓴 줄 수를 응답 헤더로 받는다(src/lib/meter.js). METER=0으로 돌리면 끄고 운영과 같은 길로 간다.
    ...(process.env.METER === "0" ? [] : ["--var", "METER:1"]),
    "--test-scheduled", // 정해진 시각 작업을 /__scheduled 주소로 바로 돌려 볼 수 있게 한다(로컬 전용)
    "--show-interactive-dev-session=false",
  ], { cwd: WORKER_DIR, env: WRANGLER_ENV });
  await waitForPort(PORTS.worker, "Worker");
};

/** Worker만 끈다(D1을 다른 프로그램으로 바꾸기 전에, 또는 환경변수를 바꿔 다시 띄울 때). */
export const stopWorker = async () => {
  const index = children.findIndex((child) => child.spawnfile === WRANGLER);
  const [child] = children.splice(index, 1);
  const closed = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await closed;
};
