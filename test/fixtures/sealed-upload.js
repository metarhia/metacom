'use strict';

// Client in its own process: a protected upload at full speed to a server
// whose crypto threads the test keeps busy

const { connectRelay, initiator } = require('../helpers/sealed.js');
const { until } = require('../helpers/until.js');

const report = (message) =>
  void process.stdout.write(`${JSON.stringify(message)}\n`);

const main = async (port, fingerprint, size) => {
  const protection = initiator(fingerprint);
  const options = { callTimeout: 60000 };
  const connected = connectRelay(port, protection, options);
  const { client, relay, errors } = connected;
  await client.open();
  await client.load('secure');
  await until(() => client.protection.endpoint.state === 'established');
  const writable = client.createStream('u', size, { protect: true });
  const counting = client.api.secure.count({ id: writable.id });
  const chunk = new Uint8Array(64 * 1024).fill(3);
  report({ uploading: true });
  for (let sent = 0; sent < size; sent += chunk.length) {
    if (!writable.write(chunk)) await writable.drain();
  }
  writable.end();
  const total = await counting;
  const codes = errors.map(({ code }) => code);
  report({ total, closes: relay.closes, codes });
  client.close();
};

// node --test also loads fixtures as test files, only a parent passes args
const [port, fingerprint, size] = process.argv.slice(2);
if (port) {
  main(Number(port), fingerprint, Number(size)).catch((error) => {
    report({ error: error.message, code: error.code });
    process.exitCode = 1;
  });
}
