/* Opens web links and the folder picker on Linux, where Blood's ui.desktop is a stub.
 * Both wait on worker threads, so the window keeps answering the desktop. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <stdint.h>
#include <stddef.h>

#if defined(__linux__)
#include <dbus/dbus.h>
#include <fcntl.h>
#include <pthread.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define PORTAL "org.freedesktop.portal.Desktop"
#define PICK_CANCELLED (-1)
#define PICK_FAILED (-2)
#define PICK_CLOSED (-3)

extern char **environ;

enum { IDLE, WAITING, DONE };
static atomic_int pick_state;
static int pick_result;
static char pick_path[4096];

static int detach(void *(*run)(void *), void *arg) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, run, arg) != 0) return -1;
    pthread_detach(thread);
    return 0;
}

typedef struct { int32_t tag; char url[]; } Opener;
static atomic_int openers_watched, openers_failed;

static int spawn_opener(char *url, pid_t *pid) {
    char *argv[] = { "xdg-open", url, NULL };
    posix_spawn_file_actions_t files;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_init(&files);
    posix_spawn_file_actions_addopen(&files, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen(&files, 1, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addopen(&files, 2, "/dev/null", O_WRONLY, 0);
    posix_spawnattr_init(&attr);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID);
    int failed = posix_spawnp(pid, "xdg-open", &files, &attr, argv, environ);
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attr);
    return failed;
}

/* xdg-open may stay alive as long as the browser, so only a failure in the first seconds counts. */
static void *open_worker(void *arg) {
    Opener *job = arg;
    int status = 0;
    pid_t pid, got = 0;
    int failed = spawn_opener(job->url, &pid);
    for (int i = 0; i < 100 && got == 0 && !failed; i++) {
        nanosleep(&(struct timespec){ .tv_nsec = 50 * 1000 * 1000 }, NULL);
        got = waitpid(pid, &status, WNOHANG);
    }
    if (!failed && got == pid) failed = !WIFEXITED(status) || WEXITSTATUS(status) != 0;
    if (failed) atomic_fetch_or(&openers_failed, job->tag);
    free(job);
    atomic_fetch_sub(&openers_watched, 1);
    if (got == 0 && !failed) waitpid(pid, NULL, 0);
    return NULL;
}

/* Hands the link to xdg-open. A failure shows up later as `tag`, one bit, in bv_desktop_open_poll. */
int32_t bv_desktop_open_url(const uint8_t *url, size_t len, int32_t tag) {
    Opener *job = malloc(sizeof(*job) + len + 1);
    if (!job) return -1;
    job->tag = tag;
    memcpy(job->url, url, len);
    job->url[len] = 0;
    atomic_fetch_add(&openers_watched, 1);
    if (detach(open_worker, job) == 0) return 0;
    atomic_fetch_sub(&openers_watched, 1);
    free(job);
    return -1;
}

/* The tags that failed since the last call, or -1 when none did and none is being watched. */
int32_t bv_desktop_open_poll(void) {
    int watched = atomic_load(&openers_watched);
    int failed = atomic_exchange(&openers_failed, 0);
    return failed || watched ? failed : -1;
}

static int hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Turns a local file URI into a path. KDE ends a folder with a slash, which would leave the
 * vault without a name and with settings of its own. */
static int file_path(const char *uri, char *out, size_t cap) {
    if (strncmp(uri, "file:///", 8) != 0) return -1;
    size_t n = 0;
    for (const char *p = uri + 7; *p; p++) {
        char c = *p;
        if (c == '%') {
            int hi = hex(p[1]), lo = hi < 0 ? -1 : hex(p[2]);
            if (lo < 0 || (hi == 0 && lo == 0)) return -1;
            c = (char)(hi * 16 + lo);
            p += 2;
        }
        if (n + 1 >= cap) return -1;
        out[n++] = c;
    }
    while (n > 1 && out[n - 1] == '/') n--;
    out[n] = 0;
    return 0;
}

static void option(DBusMessageIter *options, const char *key, int type, const char *signature, const void *value) {
    DBusMessageIter entry, variant;
    dbus_message_iter_open_container(options, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
    dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &key);
    dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, signature, &variant);
    dbus_message_iter_append_basic(&variant, type, value);
    dbus_message_iter_close_container(&entry, &variant);
    dbus_message_iter_close_container(options, &entry);
}

/* Reads the Response signal: a status, then the options with the chosen `uris`. */
static int response(DBusMessage *msg) {
    DBusMessageIter args, options;
    if (!dbus_message_has_signature(msg, "ua{sv}") || !dbus_message_iter_init(msg, &args)) return PICK_FAILED;
    dbus_uint32_t status;
    dbus_message_iter_get_basic(&args, &status);
    /* GTK's dialog answers 2 for Escape and the close button, and so does a backend that broke. */
    if (status != 0) return status == 1 ? PICK_CANCELLED : PICK_CLOSED;
    dbus_message_iter_next(&args);
    for (dbus_message_iter_recurse(&args, &options);
         dbus_message_iter_get_arg_type(&options) == DBUS_TYPE_DICT_ENTRY;
         dbus_message_iter_next(&options)) {
        DBusMessageIter entry, variant, uris;
        const char *key, *uri;
        dbus_message_iter_recurse(&options, &entry);
        dbus_message_iter_get_basic(&entry, &key);
        if (strcmp(key, "uris") != 0) continue;
        dbus_message_iter_next(&entry);
        dbus_message_iter_recurse(&entry, &variant);
        if (dbus_message_iter_get_arg_type(&variant) != DBUS_TYPE_ARRAY) return PICK_FAILED;
        dbus_message_iter_recurse(&variant, &uris);
        if (dbus_message_iter_get_arg_type(&uris) != DBUS_TYPE_STRING) return PICK_FAILED;
        dbus_message_iter_get_basic(&uris, &uri);
        return file_path(uri, pick_path, sizeof(pick_path)) == 0 ? (int)strlen(pick_path) : PICK_FAILED;
    }
    return PICK_FAILED;
}

/* Whether the portal that took the request has left the bus, so no Response will come. */
static int portal_gone(DBusMessage *msg, const char *owner) {
    const char *name, *before, *after;
    return dbus_message_is_signal(msg, DBUS_INTERFACE_DBUS, "NameOwnerChanged") &&
           dbus_message_get_args(msg, NULL, DBUS_TYPE_STRING, &name, DBUS_TYPE_STRING, &before,
                                 DBUS_TYPE_STRING, &after, DBUS_TYPE_INVALID) &&
           strcmp(name, PORTAL) == 0 && strcmp(before, owner) == 0;
}

static int pick(DBusConnection *conn) {
    /* Listen before asking, so a quick answer is not missed. */
    dbus_bus_add_match(conn, "type='signal',sender='" PORTAL "',"
                             "interface='org.freedesktop.portal.Request',member='Response'", NULL);
    dbus_bus_add_match(conn, "type='signal',sender='" DBUS_SERVICE_DBUS "',interface='" DBUS_INTERFACE_DBUS "',"
                             "member='NameOwnerChanged',arg0='" PORTAL "'", NULL);
    DBusMessage *call = dbus_message_new_method_call(PORTAL, "/org/freedesktop/portal/desktop",
                                                     "org.freedesktop.portal.FileChooser", "OpenFile");
    if (!call) return PICK_FAILED;
    const char *parent = "", *title = "Open a folder of notes";
    char token[48];
    const char *token_text = token;
    dbus_bool_t yes = TRUE;
    snprintf(token, sizeof(token), "bloodvault_%ld_%ld", (long)getpid(), (long)time(NULL));
    DBusMessageIter args, options;
    dbus_message_iter_init_append(call, &args);
    dbus_message_iter_append_basic(&args, DBUS_TYPE_STRING, &parent);
    dbus_message_iter_append_basic(&args, DBUS_TYPE_STRING, &title);
    dbus_message_iter_open_container(&args, DBUS_TYPE_ARRAY, "{sv}", &options);
    option(&options, "handle_token", DBUS_TYPE_STRING, "s", &token_text);
    option(&options, "directory", DBUS_TYPE_BOOLEAN, "b", &yes);
    dbus_message_iter_close_container(&args, &options);
    DBusMessage *reply = dbus_connection_send_with_reply_and_block(conn, call, DBUS_TIMEOUT_USE_DEFAULT, NULL);
    dbus_message_unref(call);
    if (!reply) return PICK_FAILED;
    const char *handle = NULL, *owner = dbus_message_get_sender(reply);
    int result = PICK_FAILED;
    if (!dbus_message_get_args(reply, NULL, DBUS_TYPE_OBJECT_PATH, &handle, DBUS_TYPE_INVALID)) goto out;
    for (;;) {
        DBusMessage *msg;
        while ((msg = dbus_connection_pop_message(conn))) {
            int ours = dbus_message_is_signal(msg, "org.freedesktop.portal.Request", "Response") &&
                       dbus_message_has_path(msg, handle);
            if (ours) result = response(msg);
            int over = ours || portal_gone(msg, owner);
            dbus_message_unref(msg);
            if (over) goto out;
        }
        if (!dbus_connection_read_write(conn, -1)) goto out;
    }
out:
    dbus_message_unref(reply);
    return result;
}

static void *pick_worker(void *arg) {
    (void)arg;
    pick_result = PICK_FAILED;
    DBusConnection *conn = dbus_bus_get_private(DBUS_BUS_SESSION, NULL);
    if (conn) {
        dbus_connection_set_exit_on_disconnect(conn, FALSE);
        pick_result = pick(conn);
        dbus_connection_close(conn);
        dbus_connection_unref(conn);
    }
    atomic_store(&pick_state, DONE);
    return NULL;
}

int32_t bv_desktop_pick_start(void) {
    int idle = IDLE;
    if (!atomic_compare_exchange_strong(&pick_state, &idle, WAITING)) return -1;
    if (detach(pick_worker, NULL) != 0) { atomic_store(&pick_state, IDLE); return -1; }
    return 0;
}

/* The length of the chosen path, 0 while the dialog is open, -1 if cancelled, -2 if it failed,
 * -3 if it closed without an answer. */
int32_t bv_desktop_pick_poll(uint8_t *out, size_t cap) {
    if (atomic_load(&pick_state) != DONE) return 0;
    int result = pick_result;
    if (result > 0) {
        if ((size_t)result > cap) result = PICK_FAILED;
        else memcpy(out, pick_path, (size_t)result);
    }
    atomic_store(&pick_state, IDLE);
    return result;
}
#else
int32_t bv_desktop_open_url(const uint8_t *url, size_t len, int32_t tag) { (void)url; (void)len; (void)tag; return -1; }
int32_t bv_desktop_open_poll(void) { return -1; }
int32_t bv_desktop_pick_start(void) { return -1; }
int32_t bv_desktop_pick_poll(uint8_t *out, size_t cap) { (void)out; (void)cap; return -2; }
#endif
