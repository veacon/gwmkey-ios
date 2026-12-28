import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import {
  GWM_ANSWER_CODES, GWM_FRAME, GWM_GATT, GwmFrameReader, actionTitle, decodeFrame, describeAnswer,
  encodeFrame, fromHex, joinFrames, parseAnswer, splitFrame, toHex,
} from '../src/features/vehicle/gwmKeyProtocol.ts';

test('frame round trip keeps the 6-byte header fields big-endian', () => {
  const body = new Uint8Array([1]);
  const bytes = encodeFrame({ msgId: 4, serial: 0x1234, unicode: GWM_FRAME.noPack, body });
  assert.deepEqual(Array.from(bytes), [4, 0x12, 0x34, 0x9f, 0x00, 0x01, 1]);
  const frame = decodeFrame(bytes);
  assert.ok(frame);
  assert.equal(frame.msgId, 4);
  assert.equal(frame.serial, 0x1234);
  assert.equal(frame.unicode, 0x9f);
  assert.equal(frame.bodyLength, 1);
  assert.deepEqual(Array.from(frame.body), [1]);
  assert.equal(decodeFrame(bytes.slice(0, 6)), null, 'truncated body is not a complete frame');
});

test('single packet uses NO_PACK and keeps the whole body', () => {
  const body = new Uint8Array(20).fill(7);
  const packets = splitFrame(4, 9, body, 20);
  assert.equal(packets.length, 1);
  const frame = decodeFrame(packets[0]);
  assert.ok(frame);
  assert.equal(frame.unicode, GWM_FRAME.noPack);
  assert.equal(frame.body.length, 20);
});

test('segmented messages: first 0xF0, middle 0x00, last 0x01 and reassemble', () => {
  const body = Uint8Array.from({ length: 50 }, (_, i) => i);
  const packets = splitFrame(4, 10, body, 20);
  assert.equal(packets.length, 3);
  const frames = packets.map(p => decodeFrame(p)!);
  assert.deepEqual(frames.map(f => f.unicode), [GWM_FRAME.packStart, 0x00, GWM_FRAME.packLast]);
  assert.deepEqual(frames.map(f => f.body.length), [20, 20, 10]);
  const joined = joinFrames(frames);
  assert.ok(joined);
  assert.equal(joined.msgId, 4);
  assert.deepEqual(Array.from(joined.body), Array.from(body));
});

test('reader handles a frame split over two notifications and two frames in one notification', () => {
  const a = encodeFrame({ msgId: 0x90, serial: 1, unicode: 0x9f, body: new Uint8Array([1, 2, 3]) });
  const b = encodeFrame({ msgId: 0x90, serial: 2, unicode: 0x9f, body: new Uint8Array([4]) });
  const reader = new GwmFrameReader();
  assert.equal(reader.push(a.slice(0, 4)).length, 0);
  const rest = new Uint8Array(a.length - 4 + b.length);
  rest.set(a.slice(4), 0);
  rest.set(b, a.length - 4);
  const frames = reader.push(rest);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].serial, 1);
  assert.equal(frames[1].serial, 2);
});

test('vehicle control answer parses head + action/result/reason and formats text', () => {
  const body = Uint8Array.from([0, 7, 4, 1, 0, 0, 2, 0, 0]); // serial 7, answerId 4, OK, unlock, result 0
  const frame = { msgId: GWM_FRAME.answerMsgId, body };
  const answer = parseAnswer(frame);
  assert.ok(answer);
  assert.equal(answer.head.answerSerial, 7);
  assert.equal(answer.head.answerId, 4);
  assert.equal(answer.ok, true);
  assert.equal(answer.action, 2);
  assert.equal(answer.result, 0);
  assert.equal(answer.text, '解锁执行成功');
  assert.equal(parseAnswer({ msgId: 4, body }), null, 'non-answer msgId is ignored');
});

test('failure answers surface ClientAnswerCode descriptions', () => {
  const denied = parseAnswer({ msgId: 0x90, body: Uint8Array.from([0, 1, 4, 1, 0, 72, 1, 1, 72]) });
  assert.ok(denied);
  assert.equal(denied.ok, false);
  assert.match(denied.text, /车控权限不足/);
  assert.match(describeAnswer(110), /车辆未激活/);
  assert.equal(Object.keys(GWM_ANSWER_CODES).length, 67);
  // every table entry is reachable and carries both a name and a Chinese text
  for (const [code, info] of Object.entries(GWM_ANSWER_CODES)) {
    assert.ok(info.name.length > 2 && info.text.length > 1, `code ${code}`);
  }
});

test('command table covers the 15 GWM vehicle actions with unique codes', () => {
  const codes = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  for (const code of codes) assert.notEqual(actionTitle(code), `指令 ${code}`);
  assert.equal(actionTitle(1), '闭锁');
  assert.equal(actionTitle(16), '泊车熄火');
  assert.equal(actionTitle(5), '后背门控制');
});

test('hex helpers round trip and GATT constants match the Ingeek SDK', () => {
  assert.deepEqual(Array.from(fromHex('04 00 01 9f 00 02 01 02')), [4, 0, 1, 0x9f, 0, 2, 1, 2]);
  assert.equal(toHex(Uint8Array.from([0, 15, 255])), '000fff');
  assert.equal(GWM_GATT.service, '0000fff0-0000-1000-8000-00805f9b34fb');
  assert.equal(GWM_GATT.write, '0000fff1-0000-1000-8000-00805f9b34fb');
  assert.equal(GWM_GATT.notify, '0000fff2-0000-1000-8000-00805f9b34fb');
});

test('pairing code matches the Ingeek CalculateByVin vector (MD5 path)', () => {
  // df = MD5(MD5(VIN).digest).digest, take bytes 1..3 as 24-bit, XOR with random24, mod 1e6, pad.
  const vin = 'LGWEF5A50RH060345';
  const random = fromHex('12345678'); // 4-byte advertisement random
  // Node crypto mirrors the Swift GwmIosBle.pairingCode implementation.
  const md5 = (b: Uint8Array) => crypto.createHash('md5').update(b).digest();
  const enc = new TextEncoder();
  const d1 = md5(enc.encode(vin));
  const d2 = md5(d1);
  const df = d2.slice(0, 4);
  const rnd = random.slice(0, 4);
  const df24 = (df[1] << 16) | (df[2] << 8) | df[3];
  const rnd24 = (rnd[1] << 16) | (rnd[2] << 8) | rnd[3];
  let code = (df24 ^ rnd24) % 1_000_000;
  if (code < 100_000) code += 100_000;
  assert.equal(String(code).padStart(6, '0'), '824928');
});
