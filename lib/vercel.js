'use strict';

// Vercel 的每个 api/*.js 都是一个独立函数入口。
// 这里把请求路由到 server.js 的统一处理函数，与本地 http 服务共用同一套逻辑。
const { handleApiHttp } = require('../server.js');

function route(pathname) {
  return function handler(req, res) {
    return handleApiHttp(req, res, pathname);
  };
}

module.exports = { route };
