/**
 * 기존 서버와 함께 쓰는 순수 코드(DB·Express에 닿지 않는 것). 같은 파일을 불러 써서 두 서버의 규칙이 갈라지지 않게 한다.
 * 기존 서버를 끄는 6단계에서 이 파일들을 worker/ 안으로 옮긴다.
 */
import constants from "../../../utils/constants.js";
import tableType from "../../../utils/tableType.js";
import scheduleHelper from "../../../utils/scheduleHelper.js";
import botFilter from "../../../utils/botFilter.js";
import validators from "../../../middlewares/validators.js";
import funnels from "../../../utils/funnels.js";
import abStats from "../../../utils/abStats.js";
import landingExperiment from "../../../utils/landingExperiment.js";
import tableExperiment from "../../../utils/tableExperiment.js";
import writeStop from "../../../middlewares/writeStop.js";

export const { VALIDATION_RULES, RATE_LIMIT } = constants;
export const { isBlankHour, isDateOnlyTable, tableTypeOf } = tableType;
export const { calculateTimeInfo, calculateSimpleTimeInfo } = scheduleHelper;
export const { isBotUserAgent } = botFilter;
export const { EVENTS, EVENT_NAMES, FUNNELS, MATURITY_FUNNEL } = funnels;
export const { wilson, newcombe, srmPValue, verdictFor, VERDICT_RULE } = abStats;
export const { LANDING_AB, landingVariantFor } = landingExperiment;
export const { TABLE_AB, tableUiFor } = tableExperiment;
export const { WRITE_STOP_MESSAGE, passesWriteStop } = writeStop;
export { validators };
