package com.leapmore.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.List;
import org.junit.Test;

/** JVM-side checks for the GWM eKey framing used by the Android plugin. */
public class GwmBleProtocolTest {
    @Test public void controlFrameIsSixByteHeaderPlusAction() {
        byte[] frame = GwmBleProtocol.encode(GwmBleProtocol.VEHICLE_CONTROL_MSG_ID, 0x1234, GwmBleProtocol.NO_PACK, new byte[] { 2 });
        assertArrayEquals(new byte[] { 4, 0x12, 0x34, (byte) 0x9F, 0, 1, 2 }, frame);
        assertEquals("0412349f000102", GwmBleProtocol.hex(frame));
    }

    @Test public void splitAndJoinKeepTheBody() {
        byte[] body = new byte[50];
        for (int i = 0; i < body.length; i++) body[i] = (byte) i;
        List<byte[]> packets = GwmBleProtocol.split(4, 10, body, 20);
        assertEquals(3, packets.size());
        assertEquals((byte) GwmBleProtocol.PACK_START, packets.get(0)[3]);
        assertEquals((byte) 0x00, packets.get(1)[3]);
        assertEquals((byte) GwmBleProtocol.PACK_LAST, packets.get(2)[3]);
        assertEquals(20, packets.get(0).length - GwmBleProtocol.HEAD_LENGTH);
        assertEquals(10, packets.get(2).length - GwmBleProtocol.HEAD_LENGTH);
    }

    @Test public void singlePacketUsesNoPack() {
        List<byte[]> packets = GwmBleProtocol.split(4, 9, new byte[20], 20);
        assertEquals(1, packets.size());
        assertEquals((byte) GwmBleProtocol.NO_PACK, packets.get(0)[3]);
    }

    @Test public void readerReassemblesAFrameSplitAcrossNotifications() {
        byte[] a = GwmBleProtocol.encode(0x90, 1, GwmBleProtocol.NO_PACK, new byte[] { 1, 2, 3 });
        byte[] b = GwmBleProtocol.encode(0x90, 2, GwmBleProtocol.NO_PACK, new byte[] { 4 });
        byte[] first = new byte[4];
        System.arraycopy(a, 0, first, 0, 4);
        byte[] second = new byte[a.length - 4 + b.length];
        System.arraycopy(a, 4, second, 0, a.length - 4);
        System.arraycopy(b, 0, second, a.length - 4, b.length);

        GwmBleProtocol.Reader reader = new GwmBleProtocol.Reader();
        assertTrue(reader.push(first).isEmpty());
        List<GwmBleProtocol.Frame> frames = reader.push(second);
        assertEquals(2, frames.size());
        assertEquals(1, frames.get(0).serial);
        assertArrayEquals(new byte[] { 1, 2, 3 }, frames.get(0).body);
        assertEquals(2, frames.get(1).serial);
        assertArrayEquals(new byte[] { 4 }, frames.get(1).body);
        assertNotNull(frames.get(0).encode());
    }

    @Test public void answerCodeTableCoversClientAnswerCode() {
        assertEquals("车控权限不足", GwmBleProtocol.answerText(72));
        assertEquals("车辆未激活", GwmBleProtocol.answerText(110));
        assertEquals("AES_CMAC 结算错误".replace("_", "_"), GwmBleProtocol.answerText(61));
        assertEquals("CRC 校验失败", GwmBleProtocol.answerText(1));
        assertNull(GwmBleProtocol.unhex("0"));
        assertEquals("指令 99", GwmBleProtocol.actionTitle(99));
        assertEquals("泊车熄火", GwmBleProtocol.actionTitle(16));
    }
}
