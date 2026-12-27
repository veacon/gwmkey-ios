#include "GwmCrypto.h"
#include <CommonCrypto/CommonCryptor.h>
#include <CommonCrypto/CommonDigest.h>
#include <CommonCrypto/CommonHMAC.h>
#include <string.h>

static void hex_encode(const uint8_t *bytes, size_t len, char *out) {
    static const char digits[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[i * 2] = digits[bytes[i] >> 4];
        out[i * 2 + 1] = digits[bytes[i] & 0x0f];
    }
    out[len * 2] = '\0';
}

void gwm_sha256_hex(const void *data, size_t len, char out_hex[65]) {
    uint8_t digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data ? data : "", len, digest);
    hex_encode(digest, CC_SHA256_DIGEST_LENGTH, out_hex);
}

void gwm_md5_hex(const void *data, size_t len, char out_hex[33]) {
    uint8_t digest[CC_MD5_DIGEST_LENGTH];
    CC_MD5(data ? data : "", len, digest);
    hex_encode(digest, CC_MD5_DIGEST_LENGTH, out_hex);
}

void gwm_hmac_sha1_raw(const void *key, size_t key_len, const void *msg, size_t msg_len, uint8_t out[20]) {
    CCHmac(kCCHmacAlgSHA1, key, key_len, msg, msg_len, out);
}

void gwm_hmac_sha256_raw(const void *key, size_t key_len, const void *msg, size_t msg_len, uint8_t out[32]) {
    CCHmac(kCCHmacAlgSHA256, key, key_len, msg, msg_len, out);
}

long gwm_aes_cbc_encrypt(const uint8_t *key, size_t key_len, const uint8_t *iv,
                         const uint8_t *in, size_t in_len, uint8_t *out) {
    size_t out_cap = in_len + kCCBlockSizeAES128;
    size_t moved = 0;
    CCCryptorStatus st = CCCrypt(kCCEncrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding,
                                 key, key_len, iv, in, in_len, out, out_cap, &moved);
    return st == kCCSuccess ? (long)moved : -1L;
}

long gwm_aes_cbc_decrypt(const uint8_t *key, size_t key_len, const uint8_t *iv,
                         const uint8_t *in, size_t in_len, uint8_t *out) {
    size_t out_cap = in_len;
    size_t moved = 0;
    CCCryptorStatus st = CCCrypt(kCCDecrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding,
                                 key, key_len, iv, in, in_len, out, out_cap, &moved);
    return st == kCCSuccess ? (long)moved : -1L;
}

void gwm_evp_bytes_to_key(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len,
                          uint8_t *out, size_t out_len) {
    uint8_t material[64];
    uint8_t prev[CC_MD5_DIGEST_LENGTH];
    size_t prev_len = 0, written = 0;
    memset(material, 0, sizeof(material));
    while (written < out_len && written + 16 <= sizeof(material)) {
        CC_MD5_CTX ctx;
        CC_MD5_Init(&ctx);
        if (prev_len > 0) CC_MD5_Update(&ctx, prev, (CC_LONG)prev_len);
        if (pass && pass_len > 0) CC_MD5_Update(&ctx, pass, (CC_LONG)pass_len);
        if (salt && salt_len > 0) CC_MD5_Update(&ctx, salt, (CC_LONG)salt_len);
        CC_MD5_Final(prev, &ctx);
        prev_len = sizeof(prev);
        memcpy(material + written, prev, prev_len);
        written += prev_len;
    }
    if (out_len > 0) memcpy(out, material, out_len);
    memset(material, 0, sizeof(material));
    memset(prev, 0, sizeof(prev));
}
