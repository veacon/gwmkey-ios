// GWM eKey BLE protocol (from the decompiled com.gwm.fusion v2.2.3 / Ingeek eKey SDK).
// Pure TypeScript, no DOM/Capacitor imports: shared by the page, the demo car emulator
// and the node tests. Byte order of multi-byte header fields is big-endian (assumed; see
// GWM_INTEGRATION.md "需实车校准" notes).

export const GWM_GATT = {
  service: '0000fff0-0000-1000-8000-00805f9b34fb',
  write: '0000fff1-0000-1000-8000-00805f9b34fb',
  notify: '0000fff2-0000-1000-8000-00805f9b34fb',
  cccd: '00002902-0000-1000-8000-00805f9b34fb',
} as const;

export const GWM_FRAME = {
  headLength: 6,
  packStart: 0xf0, // -16: first packet of a segmented message
  packLast: 0x01, // last packet of a segmented message
  noPack: 0x9f, // -95: single packet, not segmented
  answerMsgId: 0x90, // -112: vehicle answer frame
  vehicleControlMsgId: 4, // BleVehicleControlRequest
} as const;

/** Length of the answer payload head (BleBaseResponse.BODY_HEAD_LEN). */
export const GWM_ANSWER_HEAD_LENGTH = 6;

export type GwmFrame = {
  msgId: number;
  serial: number;
  unicode: number;
  bodyLength: number;
  body: Uint8Array;
};

export type GwmAnswerHead = {
  answerSerial: number;
  answerId: number; // request msgId being answered (e.g. 4 = vehicle control)
  stage: number;
  res: number;
  errCode: number; // 0 = OK, otherwise ClientAnswerCode
};

export type GwmAnswer = {
  head: GwmAnswerHead;
  action: number | null; // vehicle control payload: action code (1..16)
  result: number | null; // 0 = success
  reason: number | null; // failure reason (ClientAnswerCode)
  data: Uint8Array;
  ok: boolean;
  text: string;
};

export function encodeFrame(frame: Pick<GwmFrame, 'msgId' | 'serial' | 'unicode' | 'body'>): Uint8Array {
  const body = frame.body ?? new Uint8Array(0);
  const out = new Uint8Array(GWM_FRAME.headLength + body.length);
  out[0] = frame.msgId & 0xff;
  out[1] = (frame.serial >>> 8) & 0xff;
  out[2] = frame.serial & 0xff;
  out[3] = frame.unicode & 0xff;
  out[4] = (body.length >>> 8) & 0xff;
  out[5] = body.length & 0xff;
  out.set(body, GWM_FRAME.headLength);
  return out;
}

export function decodeFrame(bytes: Uint8Array): GwmFrame | null {
  if (bytes.length < GWM_FRAME.headLength) return null;
  const msgId = bytes[0];
  const serial = (bytes[1] << 8) | bytes[2];
  const unicode = bytes[3];
  const bodyLength = (bytes[4] << 8) | bytes[5];
  if (bytes.length < GWM_FRAME.headLength + bodyLength) return null;
  return { msgId, serial, unicode, bodyLength, body: bytes.slice(GWM_FRAME.headLength, GWM_FRAME.headLength + bodyLength) };
}

/**
 * Split one application message into BLE write packets. Every packet carries the
 * 6-byte header; single packet uses NO_PACK (0x9F), otherwise the first packet is
 * marked PACK_START (0xF0), the last PACK_LAST (0x01) and middle packets carry 0x00.
 * `maxPacketBody` = ATT MTU - 3 - 6.
 */
export function splitFrame(msgId: number, serial: number, body: Uint8Array, maxPacketBody: number): Uint8Array[] {
  const limit = Math.max(1, Math.floor(maxPacketBody));
  if (body.length <= limit) return [encodeFrame({ msgId, serial, unicode: GWM_FRAME.noPack, body })];
  const packets: Uint8Array[] = [];
  for (let offset = 0, index = 0; offset < body.length; offset += limit, index++) {
    const chunk = body.slice(offset, Math.min(body.length, offset + limit));
    const last = offset + limit >= body.length;
    const unicode = index === 0 ? GWM_FRAME.packStart : last ? GWM_FRAME.packLast : 0x00;
    packets.push(encodeFrame({ msgId, serial, unicode, body: chunk }));
  }
  return packets;
}

/** Reassemble segmented packets produced by splitFrame (first packet's msgId wins). */
export function joinFrames(frames: Pick<GwmFrame, 'msgId' | 'unicode' | 'body'>[]): { msgId: number; body: Uint8Array } | null {
  if (!frames.length) return null;
  const total = frames.reduce((sum, f) => sum + f.body.length, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const f of frames) {
    body.set(f.body, offset);
    offset += f.body.length;
  }
  return { msgId: frames[0].msgId, body };
}

/** Incremental reader for notifications that may contain partial or multiple frames. */
export class GwmFrameReader {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): GwmFrame[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const frames: GwmFrame[] = [];
    for (;;) {
      if (this.buffer.length < GWM_FRAME.headLength) break;
      const bodyLength = (this.buffer[4] << 8) | this.buffer[5];
      const total = GWM_FRAME.headLength + bodyLength;
      if (this.buffer.length < total) break;
      const frame = decodeFrame(this.buffer.slice(0, total));
      this.buffer = this.buffer.slice(total);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  reset() {
    this.buffer = new Uint8Array(0);
  }
}

export function parseAnswerHead(body: Uint8Array): GwmAnswerHead | null {
  if (body.length < GWM_ANSWER_HEAD_LENGTH) return null;
  return {
    answerSerial: (body[0] << 8) | body[1],
    answerId: body[2],
    stage: body[3],
    res: body[4],
    errCode: body[5],
  };
}

/**
 * Decode a vehicle answer frame (msgId 0x90). Payload: 6-byte answer head followed, for a
 * vehicle-control answer (answerId 4), by [action, result, reason, ...data].
 * Layout inferred from BleBaseResponse / BleVehicleControlResponse fields; verify on a real car.
 */
export function parseAnswer(frame: Pick<GwmFrame, 'msgId' | 'body'>): GwmAnswer | null {
  if (frame.msgId !== GWM_FRAME.answerMsgId) return null;
  const head = parseAnswerHead(frame.body);
  if (!head) return null;
  const payload = frame.body.slice(GWM_ANSWER_HEAD_LENGTH);
  const control = head.answerId === GWM_FRAME.vehicleControlMsgId && payload.length >= 3;
  const action = control ? payload[0] : null;
  const result = control ? payload[1] : null;
  const reason = control ? payload[2] : null;
  const data = control ? payload.slice(3) : payload;
  const ok = head.errCode === 0 && (result === null || result === 0);
  const code = !ok ? (reason && reason !== 0 ? reason : head.errCode) : 0;
  const text = !ok
    ? (code ? describeAnswer(code) : '车端返回失败') + `（errCode=${head.errCode}${reason ? `, reason=${reason}` : ''}）`
    : action !== null ? `${actionTitle(action)}执行成功` : '车端应答成功';
  return { head, action, result, reason, data, ok, text };
}

export type GwmAction = {
  code: number;
  key: string;
  label: string;
  /** icon name from the host UI icon set (string keeps this module UI-agnostic). */
  icon: string;
  group: 'lock' | 'body' | 'find' | 'park';
  title: string;
};

export const GWM_ACTIONS: readonly GwmAction[] = [
  { code: 1, key: 'lock', label: '闭锁', icon: 'lock', group: 'lock', title: '闭锁' },
  { code: 2, key: 'unlock', label: '解锁', icon: 'unlock', group: 'lock', title: '解锁' },
  { code: 3, key: 'windowClose', label: '关车窗', icon: 'sideWindow', group: 'body', title: '车窗关闭' },
  { code: 4, key: 'sunroofClose', label: '关天窗', icon: 'roofShade', group: 'body', title: '天窗关闭' },
  { code: 12, key: 'trunkOpen', label: '开后备门', icon: 'tailgateOpen', group: 'body', title: '开启后备门' },
  { code: 13, key: 'trunkClose', label: '关后备门', icon: 'tailgate', group: 'body', title: '关闭后备门' },
  { code: 11, key: 'boxLock', label: '开启箱锁', icon: 'doorUnlock', group: 'body', title: '箱锁开启' },
  { code: 9, key: 'leftDoor', label: '左滑移门', icon: 'sideWindowOpen', group: 'body', title: '左滑移门' },
  { code: 10, key: 'rightDoor', label: '右滑移门', icon: 'sideWindowOpen', group: 'body', title: '右滑移门' },
  { code: 6, key: 'horn', label: '鸣笛', icon: 'carHorn', group: 'find', title: '寻车鸣笛' },
  { code: 7, key: 'flash', label: '闪灯', icon: 'sun', group: 'find', title: '寻车闪灯' },
  { code: 8, key: 'hornFlash', label: '鸣笛闪灯', icon: 'carHorn', group: 'find', title: '寻车鸣笛闪灯' },
  { code: 14, key: 'parkRequest', label: '泊车请求', icon: 'parking', group: 'park', title: '泊车请求' },
  { code: 15, key: 'parkStop', label: '泊车停止', icon: 'parking', group: 'park', title: '泊车停止' },
  { code: 16, key: 'parkOff', label: '泊车熄火', icon: 'power', group: 'park', title: '泊车停止并熄火' },
];

const ACTION_TITLE: Record<number, string> = {
  1: '闭锁', 2: '解锁', 3: '车窗关闭', 4: '天窗关闭', 5: '后背门控制', 6: '鸣笛', 7: '闪灯', 8: '鸣笛闪灯',
  9: '左滑移门', 10: '右滑移门', 11: '箱锁开启', 12: '开启后备门', 13: '关闭后备门', 14: '泊车请求', 15: '泊车停止', 16: '泊车熄火',
};

export function actionTitle(code: number): string {
  return ACTION_TITLE[code] ?? `指令 ${code}`;
}

/** com.ingeek.key.ble.bean.ClientAnswerCode (67 codes). */
export const GWM_ANSWER_CODES: Record<number, { name: string; text: string }> = {
  1: { name: 'CRC_ERR', text: 'CRC 校验失败' },
  2: { name: 'INPUT_ERR', text: '输入无效参数' },
  3: { name: 'SE_NO_9000', text: 'SE 返回非 9000' },
  4: { name: 'APP_CHOOSE_ERR', text: '应用选择失败' },
  5: { name: 'APP_CHOOSE_STATUS_ERR', text: '应用选择返回状态不对' },
  6: { name: 'SDK_STATUS_ERR', text: 'SDK 状态出错' },
  7: { name: 'PACK_APDU_ERR', text: '打包 APDU 指令出错' },
  8: { name: 'SPI_BUSY', text: 'SPI 非空闲状态' },
  9: { name: 'SE_RESET_ANSWER_ERR', text: 'SE 复位应答失败' },
  10: { name: 'NO_SUPPORT_APDU', text: '不支持 APDU 指令类型' },
  11: { name: 'USE_TIME_CHECK_ERR', text: '有效期校验失败' },
  12: { name: 'GET_TIME_ERR', text: '获取时间失败' },
  13: { name: 'SET_TIME_ERR', text: '设置时间失败' },
  14: { name: 'INPUT_PARM_ERR', text: '参数项输入错误' },
  15: { name: 'TIME_FORMAT_ERR', text: '时间格式非法' },
  16: { name: 'KEY_OUT_TIMD', text: '钥匙过期' },
  17: { name: 'VEHICLE_CTRL_ERR', text: '车控指令检查失败' },
  18: { name: 'RTC_TIME_FORMAT_ERR', text: 'RTC 时间格式有误' },
  19: { name: 'T_PARM_ERR', text: 'T=1* 入参有误' },
  20: { name: 'SE_NO_RESPONSE_ERROR', text: 'SE 无响应，需要重新复位' },
  21: { name: 'SPI_RETURN_ERROR', text: 'SPI 接口返回异常' },
  22: { name: 'T_PARM_INDEX_OUT', text: 'T=1* 入参越界' },
  23: { name: 'T_PARM_OUT_OF_LIMIT', text: 'T=1* resyncs 次数达到上限' },
  24: { name: 'T_PARM_ACTIVATE_OUT_OF_LIMIT', text: '激活条件判断不满足' },
  26: { name: 'VEHICLE_TBOX_STATE_OF_EMERGENCY', text: 'TBOX 已休眠处于紧急模式' },
  32: { name: 'FRAME_INDEX_ERR', text: '帧序列错误' },
  33: { name: 'SERIAL_ERR', text: '流水号错误' },
  34: { name: 'PACK_LEN_ERR', text: '包长度与实际长度不符' },
  35: { name: 'PACK_LEN_MAX_CACHE_ERR', text: '包长度超出最大接收缓存' },
  36: { name: 'PACK_CHECK_ERR', text: '组包校验长度错误' },
  37: { name: 'MSG_ID_ERROR_OR_LEFT_PACK', text: '消息 ID 不支持或分包数据丢包' },
  48: { name: 'SOFT_INPUT_ERR', text: '输入参数错误' },
  49: { name: 'CMPK_KEY_ERROR', text: 'CMPK 灌装失败' },
  50: { name: 'CMPK_KEY_GET_ERROR', text: 'CMPK 获取失败' },
  51: { name: 'SDK_STATE_ERROR', text: 'SDK 状态错误' },
  52: { name: 'SEID_PARAM_ERROR', text: '获取 SEID 输入参数错误' },
  53: { name: 'VCK_INFO_ERROR', text: '计算 VCKinfo 的消息摘要错误' },
  54: { name: 'DK_ERROR', text: '计算 DK（VCK）失败' },
  55: { name: 'SK_ERROR', text: 'SK（会话密钥）计算失败' },
  56: { name: 'SSC_ERROR', text: 'SSC（会话计数器）计算失败' },
  57: { name: 'AUTH_CHECK_ERROR', text: '验签失败' },
  58: { name: 'AES_ENCRYPT_ERROR', text: 'AES 加密失败' },
  59: { name: 'AES_DECRYPT_ERROR', text: 'AES 解密失败' },
  60: { name: 'EIV_ERROR', text: 'eIV 计算失败' },
  61: { name: 'AES_CMAC_ERROR', text: 'AES_CMAC 结算错误' },
  62: { name: 'SESSION_DATA_ERROR', text: 'SESSION 数据不合法（AUTH 释放的挑战码）' },
  63: { name: 'CMAC_CHECK_ERROR', text: 'CMAC 校验失败' },
  64: { name: 'SDK_INIT_ERROR', text: 'SDK 初始化失败' },
  65: { name: 'KEY_STORE_ERROR', text: '密钥存储失败' },
  66: { name: 'KEY_READ_ERROR', text: '密钥读取失败' },
  67: { name: 'KEY_TIME_INVALID', text: '钥匙期限无效' },
  68: { name: 'RTC_CHECK_ERROR', text: 'RTC 校时失败' },
  69: { name: 'VCK_FORMAT_ERROR', text: 'VCKinfo 格式错误' },
  70: { name: 'RTC_TIME_FORMAT_ERROR', text: 'RTC 校时数据格式错误' },
  71: { name: 'TAG_TYPE_ERROR', text: '不支持 TAG 类型' },
  72: { name: 'COMMAND_PERMISSION_ERROR', text: '车控权限不足' },
  81: { name: 'PKI_STRUCT_ERROR', text: '数据结构错误' },
  82: { name: 'PKI_SAPCE_NOT_ENOUGH', text: '空间不足' },
  83: { name: 'PKI_ATUH_FAILED', text: '验签失败' },
  84: { name: 'PKI_CIPH_CHECK_FAILED', text: '密文数据校验错误' },
  85: { name: 'PKI_NOT_SAFTY', text: '安全状态不满足' },
  86: { name: 'PKI_FP_CERTS_NOT_EXISTED', text: '获取的 TAG 数据不存在/指纹对应的证书不存在' },
  87: { name: 'PKI_CERT_EXPIRED', text: '证书已过期' },
  88: { name: 'PKI_CHAIN_CHECK_FAILED', text: '证书链查询失败' },
  96: { name: 'KEY_UNENFORCED_ERROR', text: '钥匙未生效' },
  97: { name: 'KEY_TIMEOUT_ERROR', text: '钥匙已过期' },
  110: { name: 'VEHICLE_NOT_ENABLE', text: '车辆未激活' },
};

export function describeAnswer(code: number): string {
  const hit = GWM_ANSWER_CODES[code];
  return hit ? `${hit.text}（${hit.name}=${code}）` : `车端应答码 ${code}`;
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
