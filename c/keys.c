/* API keys in the Windows Credential Manager. No key is ever written to a file. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define _WIN32_WINNT 0x0601
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincred.h>

#define KEY_MAX 2048

enum { OK = 0, NOT_FOUND = -1, DENIED = -2, BAD_KEY = -3, BAD_SECRET = -4, FAILED = -5 };

static int wide(const uint8_t *text, size_t len, wchar_t *out, int cap) {
    if (!len) return 0;
    return MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)len, out, cap);
}

/* One target per provider: "BloodVault:<account>". */
static int target_of(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen,
                     wchar_t *out, int cap) {
    if (!slen || !alen || slen > 200 || alen > 200) return 0;
    int n = wide(service, slen, out, cap);
    if (!n) return 0;
    if (n + 1 >= cap) return 0;
    out[n++] = L':';
    int m = wide(account, alen, out + n, cap - n);
    if (!m) return 0;
    n += m;
    if (n >= cap) return 0;
    out[n] = 0;
    return n;
}

static int32_t code_of(DWORD err) {
    if (err == ERROR_NOT_FOUND) return NOT_FOUND;
    if (err == ERROR_ACCESS_DENIED) return DENIED;
    if (err == ERROR_INVALID_PARAMETER || err == ERROR_INVALID_DATA || err == ERROR_BAD_LENGTH) return BAD_SECRET;
    return FAILED;
}

int32_t bv_keys_set(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen,
                    const uint8_t *secret, size_t n) {
    wchar_t target[512], user[256];
    if (!target_of(service, slen, account, alen, target, 512)) return BAD_KEY;
    if (!n || n > KEY_MAX) return BAD_SECRET;
    for (size_t i = 0; i < n; ++i) if (secret[i] < 33 || secret[i] > 126) return BAD_SECRET;
    int u = wide(account, alen, user, 256);
    if (u <= 0 || u >= 256) return BAD_SECRET;
    /* The blob is stored as raw ASCII bytes, as stored by the Win32 API. */
    CREDENTIALW cred;
    memset(&cred, 0, sizeof(cred));
    cred.Flags = 0;
    cred.Type = CRED_TYPE_GENERIC;
    cred.TargetName = target;
    cred.Comment = L"BloodVault AI key";
    cred.CredentialBlobSize = (DWORD)n;
    cred.CredentialBlob = (LPBYTE)secret;
    cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
    cred.UserName = user;
    if (!CredWriteW(&cred, 0)) return code_of(GetLastError());
    return OK;
}

int64_t bv_keys_get(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen,
                    uint8_t *out, size_t cap) {
    wchar_t target[512];
    if (!target_of(service, slen, account, alen, target, 512)) return BAD_KEY;
    PCREDENTIALW cred = NULL;
    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, &cred)) return code_of(GetLastError());
    if (!cred) return NOT_FOUND;
    size_t n = cred->CredentialBlobSize;
    int64_t result = FAILED;
    if (n > KEY_MAX) result = BAD_SECRET;
    else if (n > cap) result = BAD_SECRET;
    else if (n == 0) result = BAD_SECRET;
    else {
        memcpy(out, cred->CredentialBlob, n);
        result = (int64_t)n;
    }
    CredFree(cred);
    return result;
}

int32_t bv_keys_delete(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen) {
    wchar_t target[512];
    if (!target_of(service, slen, account, alen, target, 512)) return BAD_KEY;
    if (!CredDeleteW(target, CRED_TYPE_GENERIC, 0)) return code_of(GetLastError());
    return OK;
}
#else
int32_t bv_keys_set(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen,
                    const uint8_t *secret, size_t n) {
    (void)service; (void)slen; (void)account; (void)alen; (void)secret; (void)n;
    return -6;
}
int64_t bv_keys_get(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen,
                    uint8_t *out, size_t cap) {
    (void)service; (void)slen; (void)account; (void)alen; (void)out; (void)cap;
    return -6;
}
int32_t bv_keys_delete(const uint8_t *service, size_t slen, const uint8_t *account, size_t alen) {
    (void)service; (void)slen; (void)account; (void)alen;
    return -6;
}
#endif
