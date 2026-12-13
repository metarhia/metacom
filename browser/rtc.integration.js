'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const { Server } = require('../lib/server.js');
const { keyFingerprint } = require('../lib/policy.js');

const noop = () => {};
const quiet = { log: noop, info: noop, warn: noop, error: noop, debug: noop };

// Ed25519 key of the test hosts: JWKs for the pages, its fingerprint
const createHostKeys = async () => {
  const { subtle } = globalThis.crypto;
  const usages = ['sign', 'verify'];
  const pair = await subtle.generateKey({ name: 'Ed25519' }, true, usages);
  const publicKey = await subtle.exportKey('jwk', pair.publicKey);
  const privateKey = await subtle.exportKey('jwk', pair.privateKey);
  const fingerprint = await keyFingerprint(pair.publicKey);
  return { pair, jwk: { publicKey, privateKey }, fingerprint };
};

const keysModule = (keys, url) => {
  const jwk = JSON.stringify(keys.jwk);
  const fingerprint = JSON.stringify(keys.fingerprint);
  return `export const hostKeys = ${jwk};
export const hostFingerprint = ${fingerprint};
export const secureUrl = ${JSON.stringify(url)};
`;
};

// Methods that run only for sealed calls: whether the call was sealed, a
// stream read in it and one written in it
const secureMethods = {
  sealed: (args, context) => context.sealed,
  upload: async ({ id }, context) => {
    const blob = await context.getStream(id).toBlob();
    return new TextDecoder().decode(await blob.arrayBuffer());
  },
  download: ({ id, text }, context) => {
    const payload = new TextEncoder().encode(text);
    const stream = context.createStream('sealed', payload.length, id);
    queueMicrotask(() => {
      stream.write(payload);
      stream.end();
    });
    return id;
  },
};

// What a tab sees of the secure methods: a sealed call, and the text of a
// protected upload and of a protected download
const expectedSealed = {
  sealed: true,
  upload: 'sealed upload 😀',
  download: 'sealed download 😀',
};

// Metacom server in this process that answers endpoint sessions
const startSecureServer = async (keys) => {
  const { publicKey, privateKey } = keys.pair;
  const identity = { publicKey, privateKey, credential: { node: 'harness' } };
  const protection = { session: 'required', identity };
  const options = { host: '127.0.0.1', port: 0, protocol: 'http' };
  const settings = { ...options, timeouts: { bind: 100 }, protection };
  const server = new Server({ console: quiet }, settings);
  server.register('test', {
    hello: ({ name }) => `Hello, ${name}`,
    who: (args, context) => context.protection,
    bind: async ({ label, data }, context) => {
      const bytes = await context.exportBinding(
        label,
        Buffer.from(data, 'hex'),
      );
      return Buffer.from(bytes).toString('hex');
    },
  });
  server.register('secure', secureMethods, { protect: true });
  await server.listen();
  return server;
};

class BrowserProtocol {
  #socket;
  #id = 0;
  #pending = new Map();
  versions = new Map();
  errors = [];

  constructor(socket) {
    this.#socket = socket;
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const request = this.#pending.get(message.id);
        if (!request) return;
        this.#pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) {
          request.reject(new Error(JSON.stringify(message.error)));
        } else {
          request.resolve(message.result);
        }
      } else if (message.method === 'ServiceWorker.workerVersionUpdated') {
        for (const version of message.params.versions) {
          this.versions.set(version.versionId, version);
        }
      } else if (message.method === 'ServiceWorker.workerErrorReported') {
        this.errors.push(message.params);
      }
    });
  }

  request(method, params = {}, sessionId) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Browser command timed out: ${method}`));
      }, 25000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  async page(url, newWindow = false, object = 'lab') {
    const { targetId } = await this.request('Target.createTarget', {
      url,
      newWindow,
    });
    const { sessionId } = await this.request('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await this.request('Runtime.enable', {}, sessionId);
    await this.wait(sessionId, `Boolean(globalThis.${object})`);
    return sessionId;
  }

  async popup(opener, url) {
    await this.evaluate(opener, `lab.openWindow(${JSON.stringify(url)})`);
    let target;
    for (let attempt = 0; attempt < 100; attempt++) {
      const { targetInfos } = await this.request('Target.getTargets');
      target = targetInfos.find((entry) => entry.url === url);
      if (target) break;
      await delay(100);
    }
    assert.ok(target, 'Example popup did not open');
    const { sessionId } = await this.request('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    });
    await this.wait(sessionId, 'Boolean(globalThis.lab)');
    return sessionId;
  }

  async evaluate(sessionId, expression) {
    const result = await this.request(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          JSON.stringify(result.exceptionDetails),
      );
    }
    return result.result.value;
  }

  async wait(sessionId, expression) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await this.evaluate(sessionId, expression)) return;
      await delay(100);
    }
    throw new Error(`Browser condition timed out: ${expression}`);
  }

  close() {
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Browser closed'));
    }
    this.#pending.clear();
    this.#socket.close();
  }
}

test(
  'Real browser: RTC tabs/windows and worker owner bridge',
  { timeout: 120000 },
  async (t) => {
    let browser = null;
    const pages = [];
    let revision = 1;
    const hostKeys = await createHostKeys();
    const secureServer = await startSecureServer(hostKeys);
    t.after(() => secureServer.close());
    const routes = {
      '/metacom.mjs': path.resolve('metacom.mjs'),
      '/metautil.js': path.resolve('node_modules/metautil/metautil.mjs'),
      '/fixture.mjs': path.resolve('browser/fixture.mjs'),
      '/relay.mjs': path.resolve('browser/relay.mjs'),
      '/worker.mjs': path.resolve('browser/worker.mjs'),
      '/ws/worker.mjs': path.resolve('browser/ws-worker.mjs'),
      '/signaling.mjs': path.resolve('examples/webrtc/signaling.mjs'),
      '/example/': path.resolve('examples/webrtc/index.html'),
      '/example/app.mjs': path.resolve('examples/webrtc/app.mjs'),
      '/example/worker.mjs': path.resolve('examples/webrtc/worker.mjs'),
      '/example/signaling.mjs': path.resolve('examples/webrtc/signaling.mjs'),
      '/example/metacom.mjs': path.resolve('metacom.mjs'),
      '/example/metautil.js': path.resolve(
        'node_modules/metautil/metautil.mjs',
      ),
    };
    const server = http.createServer(async (req, res) => {
      try {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        if (pathname === '/keys.mjs') {
          res.setHeader('Content-Type', 'text/javascript');
          const { port } = secureServer.httpServer.address();
          const url = `ws://127.0.0.1:${port}/`;
          return void res.end(keysModule(hostKeys, url));
        }
        if (pathname === '/' || pathname === '/ws/') {
          res.setHeader('Content-Type', 'text/html');
          return void res.end(
            '<!doctype html><script type="module" src="/fixture.mjs"></script>',
          );
        }
        if (!routes[pathname]) {
          res.writeHead(404);
          return void res.end();
        }
        res.setHeader(
          'Content-Type',
          pathname === '/example/' ? 'text/html' : 'text/javascript',
        );
        res.setHeader('Cache-Control', 'no-store');
        const source = await fs.readFile(routes[pathname], 'utf8');
        res.end(
          pathname === '/worker.mjs'
            ? `${source}\n// revision ${revision}\n`
            : source,
        );
      } catch (error) {
        res.writeHead(500);
        res.end(error.message);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const profile = await fs.mkdtemp(
      path.join(os.tmpdir(), 'metacom-browser-'),
    );
    const chrome = spawn(
      process.env.CHROME_BIN ?? '/usr/bin/google-chrome',
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let diagnostics = '';
    chrome.stderr.on('data', (data) => {
      diagnostics += data.toString();
    });
    t.after(async () => {
      if (browser) {
        if (browser.errors.length) {
          console.log('Worker errors:', browser.errors);
        }
        await Promise.allSettled(
          pages.map((page) =>
            browser.evaluate(
              page,
              'globalThis.lab ? lab.close() : globalThis.example?.close()',
            ),
          ),
        );
        browser.close();
      }
      chrome.kill();
      await Promise.race([once(chrome, 'exit'), delay(2000)]);
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
      await fs.rm(profile, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    });
    let endpoint;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const [port, route] = (
          await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        )
          .trim()
          .split('\n');
        endpoint = `ws://127.0.0.1:${port}${route}`;
        break;
      } catch {
        await delay(100);
      }
    }
    assert.ok(endpoint, `Chrome did not start: ${diagnostics}`);
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    browser = new BrowserProtocol(socket);
    const version = await browser.request('Browser.getVersion');
    console.log(`Verified browser: ${version.product}, ${version.userAgent}`);
    const normalize = (value) => {
      const space = value.indexOf(' ');
      const algorithm = value.slice(0, space).toLowerCase();
      return `${algorithm} ${value.slice(space + 1).toUpperCase()}`;
    };
    const sdpPairs = async (page) =>
      (await browser.evaluate(page, 'lab.sdpFingerprints()')).map((pair) => ({
        local: normalize(pair.local),
        remote: normalize(pair.remote),
      }));
    // Facts of a client page: one WebRTC hop, fingerprints equal to its SDP
    const expectWebrtc = async (page, hop, name, proof = 'fingerprint') => {
      assert.equal(hop.link, 'webrtc');
      assert.equal(hop.network, true);
      assert.equal(hop.encryption, 'dtls');
      assert.equal(hop.authenticated, proof);
      assert.equal(hop.name, name);
      assert.equal(hop.loopback, false);
      assert.equal(hop.remote, null);
      const pairs = await sdpPairs(page);
      assert.ok(
        pairs.some(
          (pair) =>
            pair.local === hop.fingerprints.local &&
            pair.remote === hop.fingerprints.remote,
        ),
        `Fingerprints differ from SDP: ${JSON.stringify([hop, pairs])}`,
      );
    };
    const expectProtection = async (page, peerName, name) => {
      await browser.wait(
        page,
        `lab.protection().hops.at(-1).route === 'direct'`,
      );
      const protection = await browser.evaluate(page, 'lab.protection()');
      assert.equal(protection.hops.length, 1, peerName);
      await expectWebrtc(page, protection.hops[0], name);
      assert.equal(protection.hops[0].route, 'direct');
      assert.equal(protection.ordinary, 'hop');
      assert.equal(protection.selected, 'refused');
      assert.equal(protection.intermediaries, 'unknown');
      assert.equal(protection.endpoint.state, 'off');
    };
    const expectHostSide = async (hostPage, peerId, clientPage) => {
      const code = `lab.hostProtection('${peerId}')`;
      await browser.wait(hostPage, `${code}?.hops[0].route === 'direct'`);
      const protection = await browser.evaluate(hostPage, code);
      await expectWebrtc(hostPage, protection.hops[0], peerId);
      const client = await browser.evaluate(clientPage, 'lab.protection()');
      const mine = protection.hops[0].fingerprints;
      const theirs = client.hops[0].fingerprints;
      assert.equal(mine.local, theirs.remote);
      assert.equal(mine.remote, theirs.local);
    };
    const host = await browser.page(`${origin}/?role=host`);
    const one = await browser.page(`${origin}/?role=one`);
    const two = await browser.page(`${origin}/?role=two`, true);
    pages.push(host, one, two);

    await t.test(
      'separate tabs/windows, independent callers and fragmentation',
      async () => {
        await browser.evaluate(host, `lab.startHost('host', ['one', 'two'])`);
        await Promise.all([
          browser.evaluate(one, `lab.connect('one', 'host')`),
          browser.evaluate(two, `lab.connect('two', 'host')`),
        ]);
        await browser.evaluate(host, 'lab.hostReady');
        const results = await Promise.all([
          browser.evaluate(one, `lab.exercise('one')`),
          browser.evaluate(two, `lab.exercise('two')`),
        ]);
        assert.deepEqual(
          results.map((result) => result.marker),
          ['one', 'two'],
        );
        await expectProtection(one, 'host', 'host');
        await expectHostSide(host, 'one', one);
        await expectHostSide(host, 'two', two);
        await browser.evaluate(one, 'lab.close()');
        assert.equal(
          (await browser.evaluate(two, `lab.exercise('survivor')`)).bytes,
          100000,
        );
        await browser.evaluate(two, 'lab.close()');
        await browser.evaluate(host, 'lab.closeHost()');
      },
    );

    const answerer = await browser.page(`${origin}/?role=answerer`);
    pages.push(answerer);
    await t.test('host offers and caller answers', async () => {
      const answering = browser.evaluate(
        answerer,
        `lab.connect('answerer', 'host', 'answerer')`,
      );
      await delay(100);
      await browser.evaluate(
        host,
        `lab.startHost('host', ['answerer'], 'offerer')`,
      );
      await answering;
      await browser.evaluate(host, 'lab.hostReady');
      assert.equal(
        (await browser.evaluate(answerer, `lab.exercise('answerer')`)).active,
        true,
      );
      await browser.evaluate(answerer, 'lab.close()');
      await browser.evaluate(host, 'lab.closeHost()');
    });

    await t.test('relay audio and video across generations', async (t) => {
      const source = one;
      const relay = host;
      const sink = two;
      const participants = [source, relay, sink];
      t.after(() =>
        Promise.allSettled(
          participants.map((page) =>
            browser.evaluate(page, 'globalThis.relay?.close()'),
          ),
        ),
      );
      const loadRelay = `(async () => {
        const { createRelayLab } = await import('/relay.mjs');
        globalThis.relay = createRelayLab();
      })()`;
      await Promise.all(
        participants.map((page) => browser.evaluate(page, loadRelay)),
      );

      await Promise.all([
        browser.evaluate(relay, `relay.open('c', 'a', 'answerer')`),
        browser.evaluate(source, `relay.open('a', 'c', 'offerer')`),
      ]);
      await browser.evaluate(source, `relay.publish('c')`);
      const hasTone = `(() => {
        const { state, peak } = relay.sourceAudio();
        return state === 'running' && peak > 0.05;
      })()`;
      await browser.wait(source, hasTone);
      await browser.evaluate(relay, `relay.playMic('a')`);
      const relaySample = `relay.sample('a', 'mic', 'camera')`;
      const upstream = await browser.evaluate(relay, relaySample);
      const hasMic = `(async () => {
        const { audioPackets, audioSamples } = await ${relaySample};
        const packetsGrew = audioPackets > ${upstream.audioPackets};
        const samplesGrew = audioSamples > ${upstream.audioSamples};
        return packetsGrew && samplesGrew;
      })()`;
      await browser.wait(relay, hasMic);
      await browser.request('Page.bringToFront', {}, sink);
      const openSink = () =>
        Promise.all([
          browser.evaluate(sink, `relay.open('b', 'c', 'answerer')`),
          browser.evaluate(relay, `relay.open('c', 'b', 'offerer')`),
        ]);
      const sinkSample = `relay.sample('c', 'relayAudio', 'relayVideo')`;
      const expectMedia = async () => {
        const start = await browser.evaluate(sink, sinkSample);
        await browser.evaluate(sink, `relay.watch('c')`);
        const isPlaying = `(async () => {
          const media = await ${sinkSample};
          const { frames, audioPackets, audioLevel, audioEnergy } = media;
          const packetsGrew = audioPackets > ${start.audioPackets};
          const energyGrew = audioEnergy > ${start.audioEnergy};
          return frames >= 3 && packetsGrew && energyGrew && audioLevel > 0;
        })()`;
        try {
          await browser.wait(sink, isPlaying);
        } catch (error) {
          const direct = await browser.evaluate(relay, relaySample);
          const forwarded = await browser.evaluate(sink, sinkSample);
          const details = JSON.stringify({ direct, forwarded });
          throw new Error(`Relay media did not arrive: ${details}`, {
            cause: error,
          });
        }
      };

      await openSink();
      await browser.evaluate(relay, `relay.forward('a', 'b')`);
      await expectMedia();

      await browser.evaluate(relay, `relay.closeLink('b')`);
      await browser.evaluate(sink, `relay.closeLink('c')`);
      await openSink();
      await expectMedia();

      await browser.evaluate(relay, `relay.clear('b')`);
      await delay(1000);
      const sinkBefore = await browser.evaluate(sink, sinkSample);
      const relayBefore = await browser.evaluate(relay, relaySample);
      await delay(1000);
      const sinkAfter = await browser.evaluate(sink, sinkSample);
      const relayAfter = await browser.evaluate(relay, relaySample);
      assert.equal(sinkAfter.frames, sinkBefore.frames, 'no relayed frames');
      assert.equal(
        sinkAfter.audioPackets,
        sinkBefore.audioPackets,
        'no relayed audio packets',
      );
      assert.equal(
        sinkAfter.videoPackets,
        sinkBefore.videoPackets,
        'no relayed video packets',
      );
      assert.ok(
        relayAfter.audioPackets > relayBefore.audioPackets,
        'upstream audio packets continued',
      );
      assert.ok(
        relayAfter.audioSamples > relayBefore.audioSamples,
        'upstream audio playout continued',
      );
      assert.ok(
        relayAfter.videoPackets > relayBefore.videoPackets,
        'upstream video continued',
      );
    });

    await t.test('endpoint session with a server over WebSocket', async () => {
      const secure = await browser.page(`${origin}/?role=secure`);
      pages.push(secure);
      const { port } = secureServer.httpServer.address();
      const url = JSON.stringify(`ws://127.0.0.1:${port}/`);
      const fingerprint = JSON.stringify(hostKeys.fingerprint);
      const code = `lab.connectSecure(${url}, ${fingerprint})`;
      const result = await browser.evaluate(secure, code);
      assert.equal(result.reply, 'Hello, browser');
      assert.equal(result.active, true);
      const { endpoint, hops } = result.protection;
      assert.equal(endpoint.state, 'established');
      assert.equal(endpoint.role, 'initiator');
      assert.equal(endpoint.binding, 'none');
      assert.equal(endpoint.audience, `ws://127.0.0.1:${port}`);
      assert.equal(endpoint.peer.fingerprint, hostKeys.fingerprint);
      assert.deepEqual(endpoint.peer.credential, { node: 'harness' });
      assert.equal(hops[0].link, 'websocket');
      assert.equal(result.protection.selected, 'endpoint');
      assert.equal(result.protection.ordinary, 'none');
      assert.equal(result.server.endpoint.state, 'established');
      assert.equal(result.server.endpoint.role, 'responder');
      assert.equal(result.server.endpoint.id, endpoint.id);
      assert.equal(Object.hasOwn(result.server.endpoint, 'exporter'), false);
      assert.equal(Object.hasOwn(endpoint, 'exporter'), false);
      assert.match(result.binding.own, /^[0-9a-f]{64}$/);
      assert.equal(result.binding.own, result.binding.server);
      assert.deepEqual(result.sealed, expectedSealed);
    });

    await t.test('sealed traffic through a worker over WebSocket', async () => {
      const tab = await browser.page(`${origin}/ws/?role=ws-tab`);
      pages.push(tab);
      const result = await browser.evaluate(tab, 'lab.connectSealedWorker()');
      assert.deepEqual(result.sealed, expectedSealed);
      assert.deepEqual(
        result.protection.hops.map((hop) => hop.link),
        ['service-worker', 'websocket'],
      );
      assert.equal(result.protection.endpoint.state, 'established');
      assert.equal(result.protection.selected, 'endpoint');
    });

    const owner = await browser.page(`${origin}/?role=owner`);
    const tabA = await browser.page(`${origin}/?role=worker-tab-a`);
    const tabB = await browser.page(`${origin}/?role=worker-tab-b`);
    pages.push(owner, tabA, tabB);
    await browser.request('ServiceWorker.enable', {}, owner);
    await t.test(
      'real service worker, local methods and shared RTC upstream',
      async () => {
        await browser.evaluate(owner, 'lab.startWorker()');
        await browser.evaluate(host, `lab.startHost('host', ['owner'])`);
        await browser.evaluate(owner, 'lab.attachOwner()');
        await browser.evaluate(host, 'lab.hostReady');
        await Promise.all([
          browser.evaluate(tabA, 'lab.connectWorker()'),
          browser.evaluate(tabB, 'lab.connectWorker()'),
        ]);
        const results = await Promise.all([
          browser.evaluate(tabA, `lab.exercise('worker-a')`),
          browser.evaluate(tabB, `lab.exercise('worker-b')`),
        ]);
        assert.ok(results.every((result) => result.bytes === 100000));
        await browser.wait(
          tabA,
          `lab.protection().hops.at(-1).route === 'direct'`,
        );
        const protection = await browser.evaluate(tabA, 'lab.protection()');
        assert.deepEqual(
          protection.hops.map((hop) => hop.link),
          ['service-worker', 'rtc-bridge', 'webrtc'],
        );
        assert.deepEqual(
          protection.hops.map((hop) => hop.network),
          [false, false, true],
        );
        await expectWebrtc(owner, protection.hops[2], 'host', 'verified');
        assert.equal(protection.hops[2].route, 'direct');
        assert.equal(protection.ordinary, 'endpoint');
        assert.equal(protection.selected, 'endpoint');
        assert.equal(protection.intermediaries, 'none');
        const { endpoint } = protection;
        assert.equal(endpoint.state, 'established');
        assert.equal(endpoint.role, 'initiator');
        assert.equal(endpoint.binding, 'dtls');
        assert.equal(endpoint.audience, 'rtc:host');
        assert.equal(endpoint.peer.fingerprint, hostKeys.fingerprint);
        assert.equal(endpoint.peer.verified, true);
        assert.deepEqual(endpoint.peer.credential, { host: 'browser' });
        const seen = await browser.evaluate(
          host,
          `lab.hostProtection('owner')`,
        );
        assert.equal(seen.endpoint.state, 'established');
        assert.equal(seen.endpoint.id, endpoint.id);
        assert.equal(seen.hops[0].authenticated, 'fingerprint');
        const other = await browser.evaluate(tabB, 'lab.protection()');
        assert.deepEqual(other.hops[2], protection.hops[2]);
        assert.equal(other.endpoint.id, endpoint.id);
        const sealed = await browser.evaluate(tabA, 'lab.exerciseSealed()');
        assert.deepEqual(sealed, expectedSealed);
      },
    );
    await t.test('owner closure and fresh attachment', async () => {
      await browser.evaluate(owner, 'lab.closeOwner()');
      await browser.wait(owner, 'lab.ownerClosed()');
      await browser.evaluate(host, 'lab.closeHost()');
      await browser.evaluate(host, `lab.startHost('host', ['owner'])`);
      await browser.evaluate(owner, 'lab.attachOwner()');
      await browser.evaluate(host, 'lab.hostReady');
      assert.equal(
        (await browser.evaluate(tabA, `lab.exercise('reattached')`)).active,
        true,
      );
    });
    await t.test(
      'worker termination resets the owner and permits reattachment',
      async () => {
        const active = [...browser.versions.values()].find(
          (entry) =>
            entry.scriptURL === `${origin}/worker.mjs` &&
            entry.status === 'activated' &&
            entry.runningStatus === 'running',
        );
        assert.ok(active, 'No running service worker version reported');
        await browser.request(
          'ServiceWorker.stopWorker',
          { versionId: active.versionId },
          owner,
        );
        await browser.wait(owner, 'lab.ownerClosed()');
        await browser.evaluate(host, 'lab.closeHost()');
        await browser.evaluate(host, `lab.startHost('host', ['owner'])`);
        await browser.evaluate(owner, 'lab.attachOwner()');
        await browser.evaluate(host, 'lab.hostReady');
        await browser.wait(tabA, 'lab.connected()');
        assert.equal(
          (await browser.evaluate(tabB, `lab.exercise('restarted')`)).active,
          true,
        );
      },
    );
    await t.test(
      'controller replacement closes the obsolete owner connection',
      async () => {
        revision++;
        await browser.evaluate(owner, 'lab.updateWorker()');
        await browser.wait(owner, 'lab.ownerClosed()');
        await browser.evaluate(host, 'lab.closeHost()');
        await browser.evaluate(host, `lab.startHost('host', ['owner'])`);
        await browser.evaluate(owner, 'lab.attachOwner()');
        await browser.evaluate(host, 'lab.hostReady');
        await browser.wait(tabA, 'lab.connected()');
        assert.equal(
          (await browser.evaluate(tabA, `lab.exercise('updated')`)).active,
          true,
        );
      },
    );
    await t.test(
      'example window signaling validates the popup source',
      async () => {
        const caller = await browser.page(`${origin}/?role=popup&mode=window`);
        const popup = await browser.popup(
          caller,
          `${origin}/?role=popup-host&mode=window`,
        );
        pages.push(caller, popup);
        await browser.evaluate(popup, `lab.startHost('host', ['popup'])`);
        const connecting = browser.evaluate(
          caller,
          `lab.connect('popup', 'host')`,
        );
        await browser.evaluate(
          caller,
          `window.postMessage({
        protocol: 'metacom:rtc', version: 999, source: 'host',
        target: 'popup', generation: 'untrusted',
      }, location.origin)`,
        );
        await connecting;
        assert.equal(
          (await browser.evaluate(caller, `lab.exercise('window')`)).bytes,
          100000,
        );
        await browser.evaluate(caller, 'lab.close()');
        await browser.evaluate(popup, 'lab.close()');
      },
    );
    await Promise.all(
      pages.map((page) => browser.evaluate(page, 'lab.close()')),
    );
    await t.test(
      'runnable tab example uses the documented public APIs',
      async () => {
        const exampleHost = await browser.page(
          `${origin}/example/?role=host&peer=caller`,
          false,
          'example',
        );
        const exampleCaller = await browser.page(
          `${origin}/example/?role=caller`,
          false,
          'example',
        );
        pages.push(exampleHost, exampleCaller);
        await browser.evaluate(exampleCaller, 'example.ready');
        assert.deepEqual(
          await browser.evaluate(exampleCaller, 'example.result'),
          { hello: 'caller' },
        );
        await browser.evaluate(exampleHost, 'example.close()');
        await browser.evaluate(exampleCaller, 'example.close()');
      },
    );
    await t.test(
      'runnable worker example includes local and remote methods',
      async () => {
        const exampleHost = await browser.page(
          `${origin}/example/?role=host&peer=owner`,
          false,
          'example',
        );
        const exampleOwner = await browser.page(
          `${origin}/example/?role=owner`,
          false,
          'example',
        );
        pages.push(exampleHost, exampleOwner);
        await browser.evaluate(exampleOwner, 'example.ready');
        const exampleClient = await browser.page(
          `${origin}/example/?role=worker-client`,
          false,
          'example',
        );
        pages.push(exampleClient);
        await browser.evaluate(exampleClient, 'example.ready');
        assert.deepEqual(
          await browser.evaluate(exampleClient, 'example.result'),
          {
            hello: 'worker-client',
            sum: 5,
          },
        );
      },
    );
  },
);
