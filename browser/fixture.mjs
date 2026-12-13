import { Metacom, MetacomPeer, MetacomRtcBridge } from './metacom.mjs';

import { broadcastSignaling, windowSignaling } from './signaling.mjs';
import { hostKeys } from './keys.mjs';

// Peer connections of this page, to compare protection with their SDP
const peerConnections = [];
const NativePeerConnection = globalThis.RTCPeerConnection;
globalThis.RTCPeerConnection = class extends NativePeerConnection {
  constructor(...args) {
    super(...args);
    peerConnections.push(this);
  }
};

const fingerprintOf = (description) => {
  const lines = (description?.sdp ?? '').split(/\r?\n/);
  const found = lines.filter((line) => line.startsWith('a=fingerprint:'));
  const values = new Set(found.map((line) => line.slice(14).trim()));
  return values.size === 1 ? [...values][0] : null;
};

// Host key the harness generated, its worker trusts the fingerprint
const importIdentity = async () => {
  const algorithm = { name: 'Ed25519' };
  const { subtle } = globalThis.crypto;
  const publicJwk = hostKeys.publicKey;
  const privateJwk = hostKeys.privateKey;
  const publicKey = await subtle.importKey('jwk', publicJwk, algorithm, true, [
    'verify',
  ]);
  const privateKey = await subtle.importKey(
    'jwk',
    privateJwk,
    algorithm,
    false,
    ['sign'],
  );
  return { publicKey, privateKey, credential: { host: 'browser' } };
};
const hostIdentity = importIdentity();

const signaling = broadcastSignaling('metacom-browser-test');
const useWindow = new URL(location.href).searchParams.get('mode') === 'window';

const rtc = (localId, peerId, role) => ({
  localId,
  peerId,
  role,
  signaling: useWindow
    ? windowSignaling(window.opener ?? globalThis.peerWindow, location.origin)
    : signaling,
  configuration: { iceServers: [] },
  handshakeTimeout: 15000,
  pingInterval: 100,
  pongTimeout: 1500,
});

const bytes = () =>
  Uint8Array.from({ length: 100000 }, (_, index) => index % 251);
const equalBytes = (actual, expected) => {
  const sameLength = actual.length === expected.length;
  const differs = (value, index) => value !== expected[index];
  if (sameLength && !actual.some(differs)) return;
  throw new Error('Browser stream bytes differ');
};

const toHex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// The same label and context, derived here by the browser and on the
// server from the two ends of one session
const exchangeBinding = async (metacom) => {
  const label = 'test/browser';
  const data = new Uint8Array([1, 2, 3, 250]);
  const own = toHex(await metacom.exportBinding(label, data));
  const server = await metacom.api.test.bind({ label, data: toHex(data) });
  return { own, server };
};

// A sealed call, then a protected upload and download, of unit `secure`
const exerciseSealed = async (metacom) => {
  await metacom.load('secure');
  const sealed = await metacom.api.secure.sealed();
  const text = 'sealed upload 😀';
  const blob = new Blob([text]);
  const uploader = metacom.createBlobUploader(blob, { protect: true });
  const uploading = metacom.api.secure.upload({ id: uploader.id });
  await uploader.upload();
  const upload = await uploading;
  const readable = metacom.createReadable({ protect: true });
  const content = 'sealed download 😀';
  await metacom.api.secure.download({ id: readable.id, text: content });
  const download = await (await readable.toBlob()).text();
  return { sealed, upload, download };
};

let host = null;
let client = null;
let owner = null;
let registration = null;

globalThis.lab = {
  hostReady: null,
  openWindow(url) {
    globalThis.peerWindow = window.open(url);
  },
  startHost(localId, peerIds, role = 'answerer') {
    host = new MetacomPeer({
      rtc: peerIds.map((id) => rtc(localId, id, role)),
      reconnectTimeout: 100,
      protection: { session: 'auto', identity: () => hostIdentity },
    });
    host.register('test', {
      echo: (args) => args,
      fail: () => {
        const error = new Error('Browser failure');
        error.code = 409;
        throw error;
      },
      notify: ({ marker }, context) => {
        context.emit('test/changed', marker);
      },
      upload: async ({ id }, context) => {
        const actual = new Uint8Array(
          await (await context.getStream(id).toBlob()).arrayBuffer(),
        );
        equalBytes(actual, bytes());
        return actual.length;
      },
      download: async ({ id }, context) => {
        const payload = bytes();
        const stream = context.createStream('browser', payload.length, id);
        if (!stream.write(payload)) await stream.toPromise('drain');
        stream.end();
        return id;
      },
    });
    const secure = {
      sealed: (args, context) => context.sealed,
      upload: async ({ id }, context) =>
        (await context.getStream(id).toBlob()).text(),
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
    host.register('secure', secure, { protect: true });
    this.hostReady = host.open();
    this.hostReady.catch(() => {});
  },
  async connect(localId, peerId, role = 'offerer') {
    client = await Metacom.connect('logical-peer', {
      transport: 'webrtc',
      rtc: rtc(localId, peerId, role),
      reconnectTimeout: 100,
    });
  },
  // WebSocket client that requires an endpoint session with the harness
  async connectSecure(url, fingerprint) {
    const protection = {
      session: 'required',
      trusted: [fingerprint],
      protect: ['secure'],
    };
    const secure = await Metacom.connect(url, { protection });
    try {
      await secure.load('test');
      const reply = await secure.api.test.hello({ name: 'browser' });
      const server = await secure.api.test.who();
      const own = JSON.parse(JSON.stringify(secure.protection));
      const sealed = await exerciseSealed(secure);
      const { active } = secure;
      const binding = await exchangeBinding(secure);
      return { reply, server, protection: own, active, sealed, binding };
    } finally {
      secure.close();
    }
  },
  protection() {
    return JSON.parse(JSON.stringify(client.protection));
  },
  hostProtection(peerId) {
    return JSON.parse(JSON.stringify(host.protection(peerId)));
  },
  sdpFingerprints() {
    return peerConnections.map((pc) => ({
      local: fingerprintOf(pc.localDescription),
      remote: fingerprintOf(pc.remoteDescription),
    }));
  },
  async exercise(marker) {
    await client.load('test');
    const payload = { marker, text: '😀'.repeat(50000) };
    const reply = await client.api.test.echo(payload);
    if (reply.marker !== marker || reply.text !== payload.text) {
      throw new Error('RPC mismatch');
    }
    try {
      await client.api.test.fail();
      throw new Error('RPC did not fail');
    } catch (error) {
      if (error.code !== 409) throw error;
    }
    const event = new Promise((resolve) => {
      const listener = (data) => {
        if (data !== marker) return;
        client.api.test.off('changed', listener);
        resolve(data);
      };
      client.api.test.on('changed', listener);
    });
    await client.api.test.notify({ marker });
    const eventData = await event;
    if (eventData !== marker) throw new Error('Event mismatch');
    const uploader = client.createBlobUploader(new Blob([bytes()]));
    const upload = client.api.test.upload({ id: uploader.id });
    await uploader.upload();
    const uploaded = await upload;
    if (uploaded !== bytes().length) throw new Error('Upload mismatch');
    const readable = client.createReadable();
    await client.api.test.download({ id: readable.id });
    equalBytes(
      new Uint8Array(await (await readable.toBlob()).arrayBuffer()),
      bytes(),
    );
    return { marker, bytes: bytes().length, active: client.active };
  },
  async startWorker() {
    registration = await navigator.serviceWorker.register('/worker.mjs', {
      type: 'module',
    });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, {
          once: true,
        });
      });
    }
    return registration.scope;
  },
  async attachOwner() {
    owner = MetacomRtcBridge.attach(
      navigator.serviceWorker.controller,
      rtc('owner', 'host', 'offerer'),
    );
    await owner.ready;
  },
  async connectWorker() {
    await this.startWorker();
    client = await Metacom.connect('logical-peer', {
      worker: navigator.serviceWorker.controller,
      reconnectTimeout: 100,
      pingInterval: 100,
      pongTimeout: 1500,
    });
    await client.load('local');
    const localSum = await client.api.local.sum({ a: 2, b: 3 });
    if (localSum !== 5) {
      throw new Error('Worker local RPC mismatch');
    }
  },
  // Tab of the worker at /ws/, whose upstream is the harness server
  async connectSealedWorker() {
    const scope = '/ws/';
    const options = { type: 'module', scope };
    await navigator.serviceWorker.register('/ws/worker.mjs', options);
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const options = { once: true };
        const { serviceWorker } = navigator;
        serviceWorker.addEventListener('controllerchange', resolve, options);
      });
    }
    const tab = await Metacom.connect(location.origin, {
      worker: navigator.serviceWorker.controller,
      reconnectTimeout: 100,
    });
    try {
      await new Promise((resolve) => {
        const check = () => {
          if (tab.protection.endpoint.state !== 'established') return;
          tab.off('protection', check);
          resolve();
        };
        tab.on('protection', check);
        check();
      });
      const sealed = await exerciseSealed(tab);
      const protection = JSON.parse(JSON.stringify(tab.protection));
      return { sealed, protection };
    } finally {
      tab.close();
    }
  },
  exerciseSealed() {
    return exerciseSealed(client);
  },
  ownerClosed() {
    return owner?.closed ?? true;
  },
  connected() {
    return client?.active ?? false;
  },
  updateWorker() {
    return registration.update();
  },
  closeOwner() {
    owner?.close();
  },
  closeHost() {
    host?.close();
  },
  async close() {
    client?.close();
    owner?.close();
    host?.close();
    signaling.close();
    for (const entry of await navigator.serviceWorker.getRegistrations()) {
      await entry.unregister();
    }
  },
};
