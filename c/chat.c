/* The UI owns one request at a time. The worker never calls back into Blood.
 * Dropping a request cancels its transfer and detaches its reply, so a new one
 * can start while the old worker winds down. The caller never supplies a URL:
 * destinations are small ids into the fixed table below. */
#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <stdatomic.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winhttp.h>
#endif

#define LIMIT (512 * 1024)

enum { DEST_GROK = 0, DEST_LOCAL = 1, DEST_BF16 = 2, DEST_OPENAI = 3, DEST_OLLAMA = 4 };

static const struct Dest {
    const char *host;
    const char *chat_path;
    const char *models_path;
    unsigned short port;
    int secure;
    int needs_key;
} DESTS[] = {
    { "api.x.ai", "/v1/responses", "/v1/models", 443, 1, 1 },
    { "127.0.0.1", "/v1/chat/completions", "/v1/models", 0, 0, 0 },
    { "api.bf16.ai", "/v1/chat/completions", "/v1/models", 443, 1, 1 },
    { "api.openai.com", "/v1/chat/completions", "/v1/models", 443, 1, 1 },
    { "127.0.0.1", "/v1/chat/completions", "/v1/models", 11434, 0, 0 },
};
#define DEST_COUNT (sizeof(DESTS) / sizeof(DESTS[0]))

typedef struct {
    atomic_int refs, done, dropped, timed_out;
    atomic_size_t used;
    atomic_uint_fast64_t last_data;
    int dest, port, method, idle_ms, status;
    char auth[2080];
    char *body;
    size_t size;
    uint8_t *reply;
#ifdef _WIN32
    atomic_uintptr_t req;
    CRITICAL_SECTION lock;
#endif
} Chat;

static Chat *current;
static atomic_int workers;

static uint64_t now_ms(void);
static void sleep_ms(int ms);
static void cancel_io(Chat *job);

static void release(Chat *job) {
    if (atomic_fetch_sub(&job->refs, 1) == 1) {
#ifdef _WIN32
        DeleteCriticalSection(&job->lock);
#endif
        free(job->body);
        free(job->reply);
        free(job);
    }
}

#ifdef _WIN32
static uint64_t now_ms(void) { return GetTickCount64(); }
static void sleep_ms(int ms) { Sleep((DWORD)ms); }

static void cancel_io(Chat *job) {
    EnterCriticalSection(&job->lock);
    uintptr_t h = (uintptr_t)atomic_exchange(&job->req, 0);
    if (h) WinHttpCloseHandle((HINTERNET)h);
    LeaveCriticalSection(&job->lock);
}

static int perform(Chat *job) {
    const struct Dest *d = &DESTS[job->dest];
    HINTERNET session = NULL, conn = NULL, req = NULL;
    WCHAR host[128], path[128], auth[2080];
    int result = -1;
    if (!MultiByteToWideChar(CP_UTF8, 0, d->host, -1, host, 128) ||
        !MultiByteToWideChar(CP_UTF8, 0, job->method ? d->models_path : d->chat_path, -1, path, 128))
        return -1;
    session = WinHttpOpen(L"BloodVault", WINHTTP_ACCESS_TYPE_NO_PROXY,
                          WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session) return -1;
    if (!WinHttpSetTimeouts(session, 5000, 5000, 10000, job->idle_ms)) goto out;
    conn = WinHttpConnect(session, host, (INTERNET_PORT)job->port, 0);
    if (!conn) goto out;
    req = WinHttpOpenRequest(conn, job->method ? L"GET" : L"POST", path, NULL, NULL, NULL,
                             d->secure ? WINHTTP_FLAG_SECURE : 0);
    if (!req) goto out;
    EnterCriticalSection(&job->lock);
    atomic_store(&job->req, (uintptr_t)req);
    LeaveCriticalSection(&job->lock);
    if (atomic_load(&job->dropped) || atomic_load(&job->timed_out)) goto out;
    DWORD policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    if (!WinHttpSetOption(req, WINHTTP_OPTION_REDIRECT_POLICY, &policy, sizeof(policy))) goto out;
    if (job->auth[0]) {
        if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, job->auth, -1, auth, 2080) ||
            !WinHttpAddRequestHeaders(req, auth, -1L, WINHTTP_ADDREQ_FLAG_ADD)) goto out;
    }
    if (atomic_load(&job->dropped) || atomic_load(&job->timed_out)) goto out;
    if (job->method) {
        if (!WinHttpSendRequest(req, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                                WINHTTP_NO_REQUEST_DATA, 0, 0, 0)) goto out;
    } else {
        if (!WinHttpSendRequest(req, L"Content-Type: application/json", -1L, job->body,
                                (DWORD)job->size, (DWORD)job->size, 0)) goto out;
    }
    if (!WinHttpReceiveResponse(req, NULL)) {
        if (GetLastError() == ERROR_WINHTTP_TIMEOUT) atomic_store(&job->timed_out, 1);
        goto out;
    }
    atomic_store(&job->last_data, now_ms());
    DWORD code = 0, len = sizeof(code);
    if (!WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             WINHTTP_HEADER_NAME_BY_INDEX, &code, &len, WINHTTP_NO_HEADER_INDEX)) goto out;
    if (code != 200) { result = (int)code; goto out; }
    DWORD declared = 0, dlen = sizeof(declared);
    BOOL has_len = WinHttpQueryHeaders(req, WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER,
                                       WINHTTP_HEADER_NAME_BY_INDEX, &declared, &dlen, WINHTTP_NO_HEADER_INDEX);
    for (;;) {
        if (atomic_load(&job->dropped) || atomic_load(&job->timed_out)) goto out;
        DWORD avail = 0;
        /* Ask how much is ready before reading, so each part is published as it arrives. */
        if (!WinHttpQueryDataAvailable(req, &avail)) {
            if (GetLastError() == ERROR_WINHTTP_TIMEOUT) atomic_store(&job->timed_out, 1);
            goto out;
        }
        if (avail == 0) {
            result = has_len && (uint64_t)declared > (uint64_t)atomic_load(&job->used) ? -1 : 200;
            break;
        }
        size_t used = atomic_load_explicit(&job->used, memory_order_relaxed);
        if (used >= LIMIT) { result = -2; break; }
        DWORD want = avail;
        if ((size_t)want > LIMIT - used) want = (DWORD)(LIMIT - used);
        DWORD got = 0;
        if (!WinHttpReadData(req, job->reply + used, want, &got)) {
            if (GetLastError() == ERROR_WINHTTP_TIMEOUT) atomic_store(&job->timed_out, 1);
            goto out;
        }
        if (!got) {
            result = has_len && (uint64_t)declared > (uint64_t)used ? -1 : 200;
            break;
        }
        atomic_store_explicit(&job->used, used + got, memory_order_release);
        atomic_store(&job->last_data, now_ms());
    }
out:
    if (atomic_load(&job->timed_out)) result = -5;
    else if (atomic_load(&job->dropped)) result = -6;
    EnterCriticalSection(&job->lock);
    uintptr_t h = (uintptr_t)atomic_exchange(&job->req, 0);
    if (h) WinHttpCloseHandle((HINTERNET)h);
    if (conn) WinHttpCloseHandle(conn);
    if (session) WinHttpCloseHandle(session);
    LeaveCriticalSection(&job->lock);
    return result;
}

static DWORD WINAPI run(void *ctx) {
#else
#include <curl/curl.h>
#include <pthread.h>
#include <time.h>

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static void sleep_ms(int ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

static void cancel_io(Chat *job) { (void)job; }

static size_t receive(char *data, size_t size, size_t count, void *ctx) {
    Chat *job = ctx;
    size_t n = size * count, want = n;
    size_t used = atomic_load_explicit(&job->used, memory_order_relaxed);
    if (n > LIMIT - used) { n = LIMIT - used; job->status = -2; }
    if (n) {
        memcpy(job->reply + used, data, n);
        atomic_store_explicit(&job->used, used + n, memory_order_release);
        atomic_store(&job->last_data, now_ms());
    }
    return job->status == -2 ? 0 : want;
}

static size_t got_header(char *data, size_t size, size_t count, void *ctx) {
    Chat *job = ctx;
    (void)data;
    atomic_store(&job->last_data, now_ms());
    return size * count;
}

static int perform(Chat *job) {
    const struct Dest *d = &DESTS[job->dest];
    char url[256];
    int result = -1, finished = 0, running = 1;
    CURLcode done = CURLE_OK;
    long http = 0;
    struct curl_slist *headers = NULL;
    CURL *curl = curl_easy_init();
    CURLM *multi = curl_multi_init();
    job->status = 0;
    if (!curl || !multi) goto out;
    if (d->secure) snprintf(url, sizeof(url), "https://%s%s", d->host, job->method ? d->models_path : d->chat_path);
    else if (job->method) snprintf(url, sizeof(url), "http://%s:%d%s", d->host, job->port, d->models_path);
    else snprintf(url, sizeof(url), "http://%s:%d%s", d->host, job->port, d->chat_path);
    if (job->auth[0]) {
        headers = curl_slist_append(headers, job->auth);
        if (!headers) goto out;
    }
    if (!job->method) {
        struct curl_slist *both = curl_slist_append(headers, "Content-Type: application/json");
        if (!both) goto out;
        headers = both;
    }
#define SET(key, value) do { if (curl_easy_setopt(curl, CURLOPT_##key, value) != CURLE_OK) goto out; } while (0)
    SET(URL, url);
    if (headers) SET(HTTPHEADER, headers);
    SET(PROXY, "");
    SET(FOLLOWLOCATION, 0L);
    SET(NOSIGNAL, 1L);
    SET(CONNECTTIMEOUT, 5L);
    SET(TIMEOUT, 0L);
    if (job->method) SET(HTTPGET, 1L);
    else {
        SET(POSTFIELDSIZE, (long)job->size);
        SET(POSTFIELDS, job->body);
    }
    SET(WRITEFUNCTION, receive);
    SET(WRITEDATA, job);
    SET(HEADERFUNCTION, got_header);
    SET(HEADERDATA, job);
    SET(NOPROGRESS, 1L);
#undef SET
    if (curl_multi_add_handle(multi, curl) != CURLM_OK) goto out;
    for (;;) {
        if (atomic_load(&job->dropped)) { result = -6; break; }
        if (atomic_load(&job->timed_out)) { result = -5; break; }
        if (job->status == -2) { result = -2; break; }
        uint64_t last = atomic_load(&job->last_data), now = now_ms();
        if (job->idle_ms > 0 && now >= last && now - last >= (uint64_t)job->idle_ms) {
            atomic_store(&job->timed_out, 1);
            result = -5;
            break;
        }
        if (curl_multi_perform(multi, &running) != CURLM_OK) { result = -1; break; }
        int queued = 0;
        CURLMsg *msg;
        while ((msg = curl_multi_info_read(multi, &queued))) {
            if (msg->msg == CURLMSG_DONE) { finished = 1; done = msg->data.result; }
        }
        if (finished) break;
        if (!running) continue;
        int wait_ms = 50;
        if (job->idle_ms > 0) {
            last = atomic_load(&job->last_data);
            now = now_ms();
            uint64_t elapsed = now >= last ? now - last : 0;
            uint64_t remain = elapsed >= (uint64_t)job->idle_ms ? 0 : (uint64_t)job->idle_ms - elapsed;
            if (remain < (uint64_t)wait_ms) wait_ms = (int)remain;
            if (wait_ms < 1) wait_ms = 1;
        }
        curl_multi_wait(multi, NULL, 0, wait_ms, NULL);
    }
    if (atomic_load(&job->dropped)) result = -6;
    else if (atomic_load(&job->timed_out)) result = -5;
    else if (job->status == -2) result = -2;
    else if (finished && done == CURLE_OK) {
        if (curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http) == CURLE_OK && http > 0) result = (int)http;
    } else {
        result = -1;
    }
out:
    if (curl) {
        if (multi) curl_multi_remove_handle(multi, curl);
        curl_easy_cleanup(curl);
    }
    if (multi) curl_multi_cleanup(multi);
    curl_slist_free_all(headers);
    return result;
}

static void *run(void *ctx) {
#endif
    Chat *job = ctx;
    job->status = perform(job);
    atomic_fetch_sub(&workers, 1);
    atomic_store_explicit(&job->done, 1, memory_order_release);
    release(job);
    return 0;
}

static void check_idle(Chat *job) {
    if (job->idle_ms <= 0 || atomic_load(&job->done) || atomic_load(&job->timed_out)) return;
    uint64_t last = atomic_load(&job->last_data), now = now_ms();
    if (now >= last && now - last >= (uint64_t)job->idle_ms) {
        atomic_store(&job->timed_out, 1);
        cancel_io(job);
    }
}

void bv_chat_drop(void) {
    Chat *job = current;
    if (!job) return;
    current = NULL;
    atomic_store(&job->dropped, 1);
    cancel_io(job);
    /* Give the worker time to leave its read so the next request gets a free slot. */
    for (int i = 0; i < 1000 && !atomic_load_explicit(&job->done, memory_order_acquire); ++i) sleep_ms(2);
    release(job);
}

static int32_t begin(int dest, int port, int method, const uint8_t *key, size_t k,
                     const uint8_t *body, size_t n, int idle_ms) {
    if (current || atomic_load(&workers) >= 3) return -3;
    if (dest < 0 || (size_t)dest >= DEST_COUNT || idle_ms <= 0) return -4;
    if (DESTS[dest].needs_key && !k) return -4;
    if (k > 2048) return -4;
    for (size_t i = 0; i < k; ++i) if (key[i] < 33 || key[i] > 126) return -4;
    if (dest == DEST_LOCAL) {
        if (port < 1 || port > 65535) return -4;
    } else {
        port = DESTS[dest].port;
    }
    if (method ? n != 0 : (!n || !body || n > LIMIT)) return -4;
    Chat *job = calloc(1, sizeof(*job));
    if (!job) return -1;
    job->reply = calloc(1, LIMIT);
    if (!job->reply) { free(job); return -1; }
    if (!method) {
        job->body = malloc(n);
        if (!job->body) { free(job->reply); free(job); return -1; }
        memcpy(job->body, body, n);
        job->size = n;
    }
    job->dest = dest;
    job->port = port;
    job->method = method;
    job->idle_ms = idle_ms;
    if (DESTS[dest].needs_key || k)
        snprintf(job->auth, sizeof(job->auth), "Authorization: Bearer %.*s", (int)k, (const char *)key);
    atomic_init(&job->refs, 2);
    atomic_init(&job->done, 0);
    atomic_init(&job->dropped, 0);
    atomic_init(&job->timed_out, 0);
    atomic_init(&job->used, 0);
    atomic_init(&job->last_data, now_ms());
    job->status = 0;
#ifdef _WIN32
    InitializeCriticalSection(&job->lock);
    atomic_init(&job->req, 0);
#endif
    atomic_fetch_add(&workers, 1);
#ifdef _WIN32
    HANDLE thread = CreateThread(NULL, 0, run, job, 0, NULL);
    if (thread) {
        CloseHandle(thread);
        current = job;
        return 0;
    }
#else
    static int initialized;
    if (!initialized) initialized = curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK;
    pthread_t thread;
    if (initialized && pthread_create(&thread, NULL, run, job) == 0) {
        pthread_detach(thread);
        current = job;
        return 0;
    }
#endif
    atomic_fetch_sub(&workers, 1);
    release(job);
    release(job);
    return -1;
}

/* POST a JSON body to the destination's chat endpoint. */
int32_t bv_chat_start(int32_t dest, int32_t port, int32_t idle_ms, const uint8_t *key, size_t k,
                      const uint8_t *body, size_t n) {
    return begin(dest, port, 0, key, k, body, n, idle_ms);
}

/* GET the destination's model list. */
int32_t bv_chat_get(int32_t dest, int32_t port, int32_t idle_ms, const uint8_t *key, size_t k) {
    return begin(dest, port, 1, key, k, NULL, 0, idle_ms);
}

int32_t bv_chat_status(void) {
    Chat *job = current;
    if (!job) return -1;
    if (atomic_load_explicit(&job->done, memory_order_acquire)) return job->status;
    check_idle(job);
    return 0;
}

/* Copies bytes from offset up to cap. Works while running and after a timeout
 * or network cut, so the received text is never lost. */
uint64_t bv_chat_read(uint8_t *out, size_t cap, uint64_t offset) {
    Chat *job = current;
    if (!job) return 0;
    if (!atomic_load_explicit(&job->done, memory_order_acquire)) check_idle(job);
    size_t used = atomic_load_explicit(&job->used, memory_order_acquire);
    if (!out || !cap || offset >= (uint64_t)used) return 0;
    size_t n = used - (size_t)offset;
    if (n > cap) n = cap;
    memcpy(out, job->reply + offset, n);
    return (uint64_t)n;
}
