/**
 * A one-connection WebSocket server, enough to play the cloudflare edge.
 *
 * The regression suite drives the gateway's half of the link, so what is needed
 * is the handshake and text frames in both directions — not a protocol
 * implementation. Writing it here keeps the suite dependency-free, which is the
 * plugin's own rule for the code it ships.
 *
 * Frames are JSON text only: the plugin's binary kinds carry request bodies and
 * relayed browser sockets, and no test sends those up the link.
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

/** One unmasked server→client text frame. */
function textFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Start the server and wait for it to listen.
 *
 * @returns {Promise<{
 *   port: number,
 *   next: (test: (message: any) => boolean, label?: string) => Promise<any>,
 *   send: (message: unknown) => void,
 *   close: () => void,
 * }>}
 */
export async function startFakeEdge() {
  const sockets = new Set();
  const received = [];
  let waiting = [];
  let cursor = 0;
  let send = () => {};

  /** Next frame matching `test`, in arrival order. */
  const next = (test, label = 'a frame') => new Promise((resolve, reject) => {
    const scan = () => {
      while (cursor < received.length) {
        const message = received[cursor];
        cursor += 1;
        if (test(message)) { resolve(message); return true; }
      }
      return false;
    };
    if (scan()) return;
    waiting.push(scan);
    setTimeout(() => reject(new Error(`no ${label}`)), 4000).unref?.();
  });

  const server = createServer((request, response) => {
    response.writeHead(426);
    response.end();
  });

  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const accept = createHash('sha1')
      .update(String(request.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    send = (message) => socket.write(textFrame(JSON.stringify(message)));

    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLength = masked ? 4 : 0;
        if (buffer.length < offset + maskLength + length) return;
        const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
        if (masked) {
          for (let index = 0; index < payload.length; index += 1) {
            payload[index] ^= buffer[offset + (index % 4)];
          }
        }
        buffer = buffer.subarray(offset + maskLength + length);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode !== 0x1) continue;
        received.push(JSON.parse(payload.toString('utf8')));
        const pending = waiting;
        waiting = [];
        for (const scan of pending) scan();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: server.address().port,
    next,
    send: (message) => send(message),
    /**
     * Drop the open sockets but keep listening.
     *
     * "The edge went away" is the failure the backoff exists for, and it has to
     * be distinguishable from "the server is gone": the redial must succeed,
     * which is how a test can tell a reset schedule from one that never reset.
     */
    drop() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

/** Wait for a condition the frames caused, rather than for a frame. */
export async function eventually(test, ms = 3000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (test()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}
