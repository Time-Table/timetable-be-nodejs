/**
 * 운영 데이터 옮기기. 기존 서버의 MongoDB(Atlas)와 새 서버의 D1을 견주어 다른 줄만 옮긴다.
 *
 *   node migrate/run.mjs to-d1    --db timetable            무엇이 다른지 보기만 한다
 *   node migrate/run.mjs to-d1    --db timetable --apply    MongoDB 내용대로 D1을 맞춘다
 *   node migrate/run.mjs switch d1 --db timetable           전환: 이제 D1이 정본이다(양쪽이 같을 때만 된다)
 *   node migrate/run.mjs to-mongo --db timetable [--apply]  되돌리기: 전환 뒤 쌓인 것을 MongoDB로 옮긴다
 *   node migrate/run.mjs switch mongo --db timetable        되돌리기 마무리: 다시 MongoDB가 정본이다
 *
 * 선택 사항
 *   --local <폴더>       Cloudflare 대신 로컬 D1(wrangler dev --persist-to 폴더)
 *   --max-writes <줄>    하루에 D1에 쓸 줄 수(기본 85,000. 하루는 한국시간 오전 9시에 바뀐다)
 *   --allow-deletes      지울 줄이 많아도 진행한다
 *
 * 지키는 것
 *   - --apply가 없으면 아무것도 쓰지 않는다.
 *   - 정본이 아닌 쪽으로만 쓴다. 전환한 뒤에 to-d1을 돌려 새 데이터를 덮는 일을 막는다.
 *   - 여러 번 돌려도 된다. 중간에 끊기거나 하루 한도가 차면 다시 돌리면 남은 것만 옮긴다.
 *   - 손님 이름·제목·내용은 화면에 찍지 않는다. 건수만 찍는다.
 * MongoDB 주소는 물어보면 붙여 넣는다(화면과 명령 기록에 남지 않는다). 환경변수 MONGO_URL로도 줄 수 있다.
 */
import readline from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { d1Statements, openD1, readD1Rows, readState, runStatements, saveMaster } from "./d1.mjs";
import { connectMongo, mongoose, readMongoRows, writeMongo } from "./mongo.mjs";
import { TABLE_NAMES, countOrderDiffs, diffRows, keepOldPasswords, normalize } from "./sync.mjs";

const LABELS = {
  tables: "표", users: "참여자", schedules: "칸별 집계", chats: "대화", deleted_users: "참여 취소", table_activations: "활성화 장부",
  visiters: "날짜별 방문", experiments: "실험", inquiries: "문의", blog_views: "블로그 조회", events: "이벤트",
};
const NAMES = { mongo: "MongoDB", d1: "D1" };
const number = (value) => value.toLocaleString("ko-KR");
class Stop extends Error {}

const askHidden = (question) => new Promise((resolve) => {
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = readline.createInterface({ input: process.stdin, output: silent, terminal: true });
  reader.question("", (answer) => { reader.close(); process.stdout.write("\n"); resolve(answer.trim()); });
});

/** 양쪽을 다 읽어 from → to로 옮길 것을 표마다 찾는다. */
const compare = async (db, from) => {
  const { rows, notes } = await readMongoRows();
  const mongo = normalize(rows);
  const d1 = normalize(await readD1Rows(db));
  if (from === "d1") d1.users = keepOldPasswords(d1.users, mongo.users);
  const [source, target] = from === "mongo" ? [mongo, d1] : [d1, mongo];
  const changes = Object.fromEntries(TABLE_NAMES.map((table) => [table, diffRows(table, source[table], target[table])]));
  const total = Object.values(changes).reduce((sum, { insert, update, remove }) => sum + insert.length + update.length + remove.length, 0);
  return { mongo, d1, source, target, changes, total, notes };
};

const print = ({ mongo, d1, changes, total, notes }) => {
  console.log("\n  MongoDB |      D1 |    넣기 |  고치기 |  지우기 | 종류");
  for (const table of TABLE_NAMES) {
    const { insert, update, remove } = changes[table];
    const cells = [mongo[table], d1[table], insert, update, remove].map((list) => number(list.length).padStart(7));
    console.log(`  ${cells.join(" | ")} | ${LABELS[table]}`);
  }
  // 고칠 줄이 있으면 어느 열이 다른지 이름만 보여 준다(값은 찍지 않는다).
  for (const table of TABLE_NAMES) {
    const counts = {};
    for (const { columns } of changes[table].update) for (const column of columns) counts[column] = (counts[column] || 0) + 1;
    const text = Object.entries(counts).map(([column, count]) => `${column} ${number(count)}`).join(", ");
    if (text) console.log(`  ${LABELS[table]}에서 다른 열: ${text}`);
  }
  for (const note of notes) console.log(`  참고: ${note}`);
  if (total === 0) {
    for (const table of ["users", "chats"]) {
      const count = countOrderDiffs(table, mongo[table], d1[table]);
      if (count) console.log(`  참고: ${LABELS[table]} 순서가 다른 표 ${count}개(내용은 같다)`);
    }
  }
};

/** 엉뚱한 DB에 이었을 때 멀쩡한 데이터를 지우지 않게 막는다. */
const checkDeletes = ({ source, target, changes }, allowDeletes) => {
  if (!source.tables.length) throw new Stop("원본에 표가 하나도 없다. 주소의 DB 이름이 맞는지 본다.");
  if (allowDeletes) return;
  for (const table of TABLE_NAMES) {
    const count = changes[table].remove.length;
    if (count > 20 && count > target[table].length * 0.1) {
      throw new Stop(`${LABELS[table]} ${number(target[table].length)}줄 중 ${number(count)}줄을 지우게 된다. 맞다면 --allow-deletes를 붙인다.`);
    }
  }
};

/** 하루 상한까지 쓰면 며칠에 나눠 옮기게 되는지. */
const printPlan = (changes, { usedToday, maxWrites }) => {
  const cost = TABLE_NAMES.flatMap((table) => d1Statements(table, changes[table])).reduce((sum, statement) => sum + statement.cost, 0);
  const days = cost <= maxWrites - usedToday ? 1 : 1 + Math.ceil((cost - (maxWrites - usedToday)) / maxWrites);
  console.log(`\nD1 쓰기 약 ${number(cost)}줄 · 하루 상한 ${number(maxWrites)}줄(오늘 이미 ${number(usedToday)}줄) · ${days}일에 나눠 옮긴다.`);
};

const main = async () => {
  const { values: options, positionals: [command, to] } = parseArgs({
    allowPositionals: true,
    options: { db: { type: "string" }, local: { type: "string" }, apply: { type: "boolean" }, "max-writes": { type: "string", default: "85000" }, "allow-deletes": { type: "boolean" } },
  });
  const from = { "to-d1": "mongo", "to-mongo": "d1", switch: { d1: "mongo", mongo: "d1" }[to] }[command];
  if (!from || !(options.db || options.local)) throw new Stop("쓰는 법: node migrate/run.mjs to-d1|to-mongo|switch d1|switch mongo --db <D1 이름> [--apply]");
  const maxWrites = Number(options["max-writes"]);
  if (!(maxWrites > 0)) throw new Stop("--max-writes에는 0보다 큰 숫자를 준다.");

  const url = process.env.MONGO_URL || await askHidden("MongoDB 주소를 붙여 넣고 Enter(화면에 보이지 않는다): ");
  const { db, close } = await openD1({ local: options.local, name: options.db });
  try {
    const { master, usedToday } = await readState(db);
    if (master !== from) {
      throw new Stop(`지금 정본은 ${NAMES[master]}다. ${NAMES[from]} 내용으로 ${NAMES[master]}를 덮을 수 없다.`);
    }
    await connectMongo(url);
    console.log(`정본: ${NAMES[master]} · MongoDB "${mongoose.connection.name}" ↔ D1 "${options.db || "로컬"}"`);
    const found = await compare(db, from);
    print(found);

    if (command === "switch") {
      if (found.total) throw new Stop("양쪽이 아직 다르다. 쓰기를 멈추고 남은 것을 옮긴 뒤 다시 한다.");
      await saveMaster(db, to);
      console.log(`\n이제 정본은 ${NAMES[to]}다.`);
      return 0;
    }
    if (!found.total) { console.log("\n양쪽이 같다. 옮길 것이 없다."); return 0; }
    if (from === "mongo") printPlan(found.changes, { usedToday, maxWrites });
    if (!options.apply) { console.log(`\n다른 줄 ${number(found.total)}개. 보기만 했다. 옮기려면 --apply를 붙인다.`); return 0; }
    checkDeletes(found, options["allow-deletes"]);

    if (from === "mongo") {
      const statements = TABLE_NAMES.flatMap((table) => d1Statements(table, found.changes[table]));
      const { written, used, left } = await runStatements(db, statements, { usedToday, maxWrites });
      console.log(`D1에 ${number(written)}줄을 썼다(오늘 합계 약 ${number(used)}줄).`);
      if (left) { console.log(`오늘 쓸 몫이 찼다. 남은 ${number(left)}줄은 한국시간 오전 9시 뒤에 같은 명령으로 이어서 옮긴다.`); return 2; }
    } else {
      for (const table of TABLE_NAMES) await writeMongo(table, found.changes[table], found.source[table]);
    }

    // 쓴 쪽의 말을 믿지 않고 양쪽을 처음부터 다시 읽어 확인한다.
    const after = await compare(db, from);
    print(after);
    console.log(after.total ? `\n아직 다른 줄이 ${number(after.total)}개 있다. 옮기는 사이에 바뀐 것이면 다시 돌린다.` : "\n다 옮겼다. 양쪽이 같다.");
    return after.total ? 2 : 0;
  } finally {
    await mongoose.disconnect();
    await close();
  }
};

main().then(
  (code) => process.exit(code),
  (error) => { console.error(error instanceof Stop ? `\n멈췄다: ${error.message}` : `\n실패: ${error.message}`); process.exit(1); },
);
