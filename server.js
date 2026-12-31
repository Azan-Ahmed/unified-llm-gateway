'use strict';
const { loadConfig } = require('./src/config');
const { createApp } = require('./src/app');

const config = loadConfig();
const { server } = createApp(config);
server.listen(config.port, config.host, () => {
  console.log(`unified-llm-gateway listening on http://${config.host}:${config.port}`);
  console.log(config.realProvider
    ? `mode: real provider (${config.providerBaseUrl}), fast=${config.fastModel} smart=${config.smartModel}`
    : `mode: mock demo (no OPENAI_API_KEY set), fast=${config.fastModel} smart=${config.smartModel}`);
  if (config.adminTokenIsDefault) console.log('WARNING: ADMIN_TOKEN not set; using demo token "admin-demo". Set ADMIN_TOKEN before deploying.');
});
