require("./instrument.js");
require("dotenv").config();
const Sentry = require("@sentry/node");

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const connectDB = require("./config/db");
const apiRoutes = require("./routes/index");
const { writeStop, isWriteStopped } = require("./middlewares/writeStop");

const port = process.env.PORT;
const app = express();
app.set("trust proxy", 1);
// 주소의 a[b]=c를 객체로 풀지 않는다(풀면 그 객체가 DB 조건으로 들어갈 수 있다). 이 서비스는 a=b 모양만 쓴다.
// Express는 첫 app.use에서 주소 해석 방식을 고정하므로 반드시 그보다 앞에 둔다.
app.set("query parser", "simple");

app.use(helmet());

app.use(cors({ origin: [process.env.CORS, "https://www.timetable2.com"] }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

connectDB();

// 쓰기 멈춤(WRITE_STOP=1)이면 읽기와 비밀번호 확인만 라우터로 넘긴다(middlewares/writeStop.js).
app.use("/api", writeStop, apiRoutes);

Sentry.setupExpressErrorHandler(app);
app.use(function onError(err, req, res, next) {
  res.statusCode = 500;
  res.end(res.sentry + "\n");
});

app.listen(port, () => {
  console.log(`App listening on port ${port}`);
  if (isWriteStopped()) console.log("쓰기 멈춤(WRITE_STOP=1): 읽기와 비밀번호 확인만 받는다.");
});
