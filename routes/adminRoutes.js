const express = require("express");
const router = express.Router();
const adminController = require("../controllers/adminController");
const analyticsController = require("../controllers/analyticsController");
const inquiryController = require("../controllers/inquiryController");
const experimentController = require("../controllers/experimentController");
const tableAbController = require("../controllers/tableAbController");
const { requireAdmin } = require("../middlewares/adminAuth");
const { adminLoginLimiter } = require("../middlewares/rateLimiters");

router.post("/login", adminLoginLimiter, adminController.login);
router.get("/verify", requireAdmin, adminController.verify);

// 아래는 모두 관리자 전용 분석 API
router.use(requireAdmin);

router.get("/trends", analyticsController.getTrends);
router.get("/audience", analyticsController.getAudience);
router.get("/chats", analyticsController.getChatFeed);
router.get("/tables/:tableId", analyticsController.getTableDetail);
// 핵심 유저 지표(2026-10-09, 하네스 specs/metrics.md, 사람 결정 6)
router.get("/metrics/overview", analyticsController.getMetricsOverview);
router.get("/inquiries", inquiryController.getInquiries);
router.patch("/inquiries/:inquiryId", inquiryController.updateInquiryStatus);
router.delete("/inquiries/:inquiryId", inquiryController.deleteInquiry);
// 랜딩 A/B 1회차 결과·중단(2026-09-29, 하네스 specs/landing-ab-manager.md)
router.get("/experiments/landing-ab", experimentController.getLandingAb);
router.post("/experiments/landing-ab/stop", experimentController.stopLandingAb);
// 표 화면 A/B 2회차 결과·시작·중단(2026-10-01, 하네스 specs/table-ab-2.md)
router.get("/experiments/table-ab", tableAbController.getReport);
router.post("/experiments/table-ab/start", tableAbController.start);
router.post("/experiments/table-ab/stop", tableAbController.stop);

module.exports = router;
