#ifndef GWM_CRYPTO_H
#define GWM_CRYPTO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void gwm_sha256_hex(const void *data, size_t len, char out_hex[65]);
void gwm_md5_hex(const void *data, size_t len, char out_hex[33]);
void gwm_hmac_sha1_raw(const void *key, size_t key_len, const void *msg, size_t msg_len, uint8_t out[20]);
void gwm_hmac_sha256_raw(const void *key, size_t key_len, const void *msg, size_t msg_len, uint8_t out[32]);

/* AES-CBC with PKCS#7 padding. out must hold in_len + 16 bytes. Returns output length or -1. */
long gwm_aes_cbc_encrypt(const uint8_t *key, size_t key_len, const uint8_t *iv,
                         const uint8_t *in, size_t in_len, uint8_t *out);
long gwm_aes_cbc_decrypt(const uint8_t *key, size_t key_len, const uint8_t *iv,
                         const uint8_t *in, size_t in_len, uint8_t *out);

/* OpenSSL EVP_BytesToKey (MD5 chain, 1 iteration), used by the G_A("Salted__") envelope. */
void gwm_evp_bytes_to_key(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len,
                          uint8_t *out, size_t out_len);

#ifdef __cplusplus
}
#endif
#endif
