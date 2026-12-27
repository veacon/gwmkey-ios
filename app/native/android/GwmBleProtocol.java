package com.leapmore.app;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * GWM eKey BLE protocol constants and framing, extracted from com.gwm.fusion v2.2.3
 * (Ingeek eKey SDK {@code com.ingeek.key.ble.bean.*}). Mirrors src/features/vehicle/gwmKeyProtocol.ts.
 * Big-endian multi-byte header fields are an assumption to validate on a real vehicle.
 */
final class GwmBleProtocol {
    static final String SERVICE = "0000fff0-0000-1000-8000-00805f9b34fb";
    static final String WRITE = "0000fff1-0000-1000-8000-00805f9b34fb";
    static final String NOTIFY = "0000fff2-0000-1000-8000-00805f9b34fb";
    static final String CCCD = "00002902-0000-1000-8000-00805f9b34fb";
    static final int HEAD_LENGTH = 6;
    static final int PACK_START = 0xF0; // first packet of a segmented message
    static final int PACK_LAST = 0x01;  // last packet of a segmented message
    static final int NO_PACK = 0x9F;    // single packet, not segmented
    static final int ANSWER_MSG_ID = 0x90;
    static final int VEHICLE_CONTROL_MSG_ID = 4;
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private GwmBleProtocol() {}

    static byte[] encode(int msgId, int serial, int unicode, byte[] body) {
        byte[] safe = body == null ? new byte[0] : body;
        byte[] out = new byte[HEAD_LENGTH + safe.length];
        out[0] = (byte) (msgId & 0xFF);
        out[1] = (byte) ((serial >>> 8) & 0xFF);
        out[2] = (byte) (serial & 0xFF);
        out[3] = (byte) (unicode & 0xFF);
        out[4] = (byte) ((safe.length >>> 8) & 0xFF);
        out[5] = (byte) (safe.length & 0xFF);
        System.arraycopy(safe, 0, out, HEAD_LENGTH, safe.length);
        return out;
    }

    /** Split one message into BLE write packets. Single packet uses NO_PACK; otherwise START / 0x00 / LAST. */
    static List<byte[]> split(int msgId, int serial, byte[] body, int maxPacketBody) {
        byte[] safe = body == null ? new byte[0] : body;
        int limit = Math.max(1, maxPacketBody);
        List<byte[]> packets = new ArrayList<>();
        if (safe.length <= limit) {
            packets.add(encode(msgId, serial, NO_PACK, safe));
            return packets;
        }
        int index = 0;
        for (int offset = 0; offset < safe.length; offset += limit, index++) {
            int end = Math.min(safe.length, offset + limit);
            byte[] chunk = new byte[end - offset];
            System.arraycopy(safe, offset, chunk, 0, chunk.length);
            boolean last = end >= safe.length;
            int unicode = index == 0 ? PACK_START : last ? PACK_LAST : 0x00;
            packets.add(encode(msgId, serial, unicode, chunk));
        }
        return packets;
    }

    static String hex(byte[] data) {
        if (data == null) return "";
        char[] out = new char[data.length * 2];
        for (int i = 0; i < data.length; i++) {
            int v = data[i] & 0xFF;
            out[i * 2] = HEX[v >>> 4];
            out[i * 2 + 1] = HEX[v & 0x0F];
        }
        return new String(out);
    }

    static byte[] unhex(String text) {
        if (text == null) return null;
        String clean = text.replaceAll("[^0-9a-fA-F]", "");
        if (clean.isEmpty() || (clean.length() & 1) != 0) return null;
        byte[] out = new byte[clean.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(clean.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    static String actionTitle(int code) {
        switch (code) {
            case 1: return "闭锁";
            case 2: return "解锁";
            case 3: return "车窗关闭";
            case 4: return "天窗关闭";
            case 5: return "后背门控制";
            case 6: return "鸣笛";
            case 7: return "闪灯";
            case 8: return "鸣笛闪灯";
            case 9: return "左滑移门";
            case 10: return "右滑移门";
            case 11: return "箱锁开启";
            case 12: return "开启后备门";
            case 13: return "关闭后备门";
            case 14: return "泊车请求";
            case 15: return "泊车停止";
            case 16: return "泊车熄火";
            default: return "指令 " + code;
        }
    }

    /** com.ingeek.key.ble.bean.ClientAnswerCode (67 codes) with the Chinese @DKValue description. */
    static String answerText(int code) {
        switch (code) {
            case 1: return "CRC 校验失败";
            case 2: return "输入无效参数";
            case 3: return "SE 返回非 9000";
            case 4: return "应用选择失败";
            case 5: return "应用选择返回状态不对";
            case 6: return "SDK 状态出错";
            case 7: return "打包 APDU 指令出错";
            case 8: return "SPI 非空闲状态";
            case 9: return "SE 复位应答失败";
            case 10: return "不支持 APDU 指令类型";
            case 11: return "有效期校验失败";
            case 12: return "获取时间失败";
            case 13: return "设置时间失败";
            case 14: return "参数项输入错误";
            case 15: return "时间格式非法";
            case 16: return "钥匙过期";
            case 17: return "车控指令检查失败";
            case 18: return "RTC 时间格式有误";
            case 19: return "T=1* 入参有误";
            case 20: return "SE 无响应，需要重新复位";
            case 21: return "SPI 接口返回异常";
            case 22: return "T=1* 入参越界";
            case 23: return "T=1* resyncs 次数达到上限";
            case 24: return "激活条件判断不满足";
            case 26: return "TBOX 已休眠处于紧急模式";
            case 32: return "帧序列错误";
            case 33: return "流水号错误";
            case 34: return "包长度与实际长度不符";
            case 35: return "包长度超出最大接收缓存";
            case 36: return "组包校验长度错误";
            case 37: return "消息 ID 不支持或分包数据丢包";
            case 48: return "输入参数错误";
            case 49: return "CMPK 灌装失败";
            case 50: return "CMPK 获取失败";
            case 51: return "SDK 状态错误";
            case 52: return "获取 SEID 输入参数错误";
            case 53: return "计算 VCKinfo 的消息摘要错误";
            case 54: return "计算 DK（VCK）失败";
            case 55: return "SK（会话密钥）计算失败";
            case 56: return "SSC（会话计数器）计算失败";
            case 57: return "验签失败";
            case 58: return "AES 加密失败";
            case 59: return "AES 解密失败";
            case 60: return "eIV 计算失败";
            case 61: return "AES_CMAC 结算错误";
            case 62: return "SESSION 数据不合法（AUTH 释放的挑战码）";
            case 63: return "CMAC 校验失败";
            case 64: return "SDK 初始化失败";
            case 65: return "密钥存储失败";
            case 66: return "密钥读取失败";
            case 67: return "钥匙期限无效";
            case 68: return "RTC 校时失败";
            case 69: return "VCKinfo 格式错误";
            case 70: return "RTC 校时数据格式错误";
            case 71: return "不支持 TAG 类型";
            case 72: return "车控权限不足";
            case 81: return "数据结构错误";
            case 82: return "空间不足";
            case 83: return "验签失败";
            case 84: return "密文数据校验错误";
            case 85: return "安全状态不满足";
            case 86: return "获取的 TAG 数据不存在/指纹对应的证书不存在";
            case 87: return "证书已过期";
            case 88: return "证书链查询失败";
            case 96: return "钥匙未生效";
            case 97: return "钥匙已过期";
            case 110: return "车辆未激活";
            default: return "车端应答码 " + code;
        }
    }

    static final class Frame {
        final int msgId;
        final int serial;
        final int unicode;
        final byte[] body;

        Frame(int msgId, int serial, int unicode, byte[] body) {
            this.msgId = msgId;
            this.serial = serial;
            this.unicode = unicode;
            this.body = body;
        }

        byte[] encode() {
            return GwmBleProtocol.encode(msgId, serial, unicode, body);
        }
    }

    /** Incremental frame reader for BLE notifications (partial or multiple frames per notification). */
    static final class Reader {
        private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();

        synchronized List<Frame> push(byte[] chunk) {
            List<Frame> frames = new ArrayList<>();
            if (chunk == null || chunk.length == 0) return frames;
            buffer.write(chunk, 0, chunk.length);
            byte[] data = buffer.toByteArray();
            int offset = 0;
            while (data.length - offset >= HEAD_LENGTH) {
                int bodyLength = ((data[offset + 4] & 0xFF) << 8) | (data[offset + 5] & 0xFF);
                int total = HEAD_LENGTH + bodyLength;
                if (data.length - offset < total) break;
                int msgId = data[offset] & 0xFF;
                int serial = ((data[offset + 1] & 0xFF) << 8) | (data[offset + 2] & 0xFF);
                int unicode = data[offset + 3] & 0xFF;
                byte[] body = new byte[bodyLength];
                System.arraycopy(data, offset + HEAD_LENGTH, body, 0, bodyLength);
                frames.add(new Frame(msgId, serial, unicode, body));
                offset += total;
            }
            buffer.reset();
            if (offset < data.length) buffer.write(data, offset, data.length - offset);
            return frames;
        }

        synchronized void reset() {
            buffer.reset();
        }
    }

    static String describe(int msgId, int serial, int unicode, int bodyLength) {
        return String.format(Locale.ROOT, "msgId=%d serial=%d unicode=0x%02x body=%dB", msgId, serial, unicode, bodyLength);
    }
}
