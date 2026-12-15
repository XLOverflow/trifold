const { appendFileSync } = require('node:fs');
const tick = setInterval(() => appendFileSync('heartbeat', process.pid + '\n'), 80);
setTimeout(() => clearInterval(tick), 10000);
