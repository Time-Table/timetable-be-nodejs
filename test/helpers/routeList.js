/** 등록된 라우트를 "METHOD /api/경로" 목록으로 뽑는다. 경로 변수는 ":tableId"처럼 템플릿 그대로다. */
const collectRoutes = () => {
  const router = require("../../routes/index");
  const found = [];

  const walk = (stack, prefix) => {
    stack.forEach((layer) => {
      if (layer.route) {
        Object.keys(layer.route.methods).forEach((method) =>
          found.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`.replace(/\/$/, "")),
        );
      } else if (layer.handle && layer.handle.stack) {
        const segment = layer.regexp.source.match(/\\\/([\w-]+)/);
        walk(layer.handle.stack, `${prefix}${segment ? `/${segment[1]}` : ""}`);
      }
    });
  };

  walk(router.stack, "/api");
  return found;
};

module.exports = { collectRoutes };
