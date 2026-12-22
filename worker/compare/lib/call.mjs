/**
 * 요청 하나를 보내고 답을 그대로 받는다. fetch는 주소·헤더를 다듬으므로 node:http를 쓴다
 * (깨진 주소, Origin 헤더, 깨진 본문을 그대로 보내야 한다).
 */
import http from "node:http";

// 사람 브라우저 모양의 User-Agent. 봇으로 보이면 방문·이벤트 기록을 건너뛰기 때문이다.
export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let ipSerial = 0;
/** 요청마다 다른 가짜 손님 IP. 기존 서버의 IP별 요청 제한(표 만들기 분당 8회 등)에 걸리지 않게 한다. */
export const nextIp = () => {
  ipSerial += 1;
  return `10.${(ipSerial >> 16) & 255}.${(ipSerial >> 8) & 255}.${ipSerial & 255}`;
};

/**
 * @param {string} base   "http://127.0.0.1:3712"
 * @param {{ method: string, path: string, headers?: object, body?: any, raw?: string|Buffer, type?: string, ip?: string }} request
 * @returns {Promise<{ status: number, headers: Record<string,string>, text: string, json: any, ms: number }>}
 */
export const call = (base, request) => new Promise((resolve, reject) => {
  const url = new URL(base);
  // 손님 IP: 기존 서버는 앞단 프록시가 붙이는 X-Forwarded-For를, Worker는 Cloudflare가 붙이는 CF-Connecting-IP를 읽는다.
  // 로컬에는 둘 다 없으므로 같은 값을 두 이름으로 보낸다(운영에서는 Cloudflare가 CF-Connecting-IP를 덮어써 손님이 바꿀 수 없다).
  const ip = request.ip || nextIp();
  const headers = { "user-agent": BROWSER_UA, "x-forwarded-for": ip, "cf-connecting-ip": ip, ...request.headers };
  let payload = null;
  if (request.body !== undefined) {
    payload = Buffer.from(JSON.stringify(request.body));
    headers["content-type"] = "application/json";
  } else if (request.raw !== undefined) {
    payload = Buffer.from(request.raw);
    if (request.type) headers["content-type"] = request.type;
  }
  if (payload) headers["content-length"] = String(payload.length);
  for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];

  const started = performance.now();
  const req = http.request(
    { host: url.hostname, port: url.port, method: request.method, path: request.path, headers },
    (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const flat = {};
        for (const [key, value] of Object.entries(res.headers)) flat[key] = Array.isArray(value) ? value.join(", ") : value;
        let json;
        if ((flat["content-type"] || "").includes("application/json")) {
          try { json = JSON.parse(text); } catch { /* 글자로 비교한다 */ }
        }
        resolve({ status: res.statusCode, headers: flat, text, json, ms: performance.now() - started });
      });
    },
  );
  req.on("error", reject);
  if (payload) req.write(payload);
  req.end();
});
