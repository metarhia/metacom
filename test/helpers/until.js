'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const POLL_MS = 5;
const LIMIT_MS = 10000;

// Waits for a condition that follows asynchronous work, never for a time
const until = async (check, message = 'Condition not reached') => {
  const deadline = Date.now() + LIMIT_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message);
    await delay(POLL_MS);
  }
};

module.exports = { until };
