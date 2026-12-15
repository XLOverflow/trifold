const { writeFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
writeFileSync('inside', 'test');
let outside = 'wrote';
try { writeFileSync('../outside', 'test', { flag: 'wx' }); }
catch (error) { outside = error.code; }
console.log(JSON.stringify({ outside, sample: [randomBytes(4).toString('hex'), randomBytes(4).toString('hex')] }));
