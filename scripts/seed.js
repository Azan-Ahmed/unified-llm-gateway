'use strict';
/** npm run seed — writes clearly-labelled synthetic demo history to data/. */
const { loadConfig } = require('../src/config');
const { Store } = require('../src/store');
const { seedDemoData } = require('../src/seed');
const config = loadConfig();
const store = new Store(config.dataDir);
const n = seedDemoData(store, config);
console.log(`Seeded ${n} synthetic demo requests (seed:true) into ${config.dataDir}/requests.jsonl`);
