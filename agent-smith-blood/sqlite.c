// The ABI bridge owns no SQL or application state. Handles live until close/finalize.
// Blood slices have explicit lengths; sqlite3_bind_text64 copies them before return.
#include <sqlite3.h>
#include <errno.h>
#include <signal.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdlib.h>
#include <limits.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>

_Static_assert(sizeof(uintptr_t) == sizeof(uint64_t), "64-bit host required");

void smith_private_umask(void) { umask(0077); }
int smith_protect_event(int fd) { return fchmod(fd, 0600); }
int smith_missing_pid(int pid) { return pid > 0 && kill(pid, 0) == -1 && errno == ESRCH; }
int smith_protect(const char *path, unsigned mode) {
    return fchmodat(AT_FDCWD, path, mode, AT_SYMLINK_NOFOLLOW);
}

uintptr_t smith_open(const char *path) {
    // Resolve symlinks in the directory (e.g. /tmp on macOS), never the leaf.
    char parent[PATH_MAX], resolved[PATH_MAX], full[PATH_MAX];
    const char *slash = strrchr(path, '/');
    if (slash && slash != path) {
        size_t n = slash - path;
        if (n >= sizeof parent) return 0;
        memcpy(parent, path, n);
        parent[n] = 0;
        if (!realpath(parent, resolved)) return 0;
        int len = snprintf(full, sizeof full, "%s%s", resolved, slash);
        if (len < 0 || (size_t)len >= sizeof full) return 0;
        path = full;
    }
    sqlite3 *db = NULL;
    if (sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW, NULL) != SQLITE_OK) {
        sqlite3_close(db);
        return 0;
    }
    sqlite3_busy_timeout(db, 5000);
    return (uintptr_t)db;
}

void smith_close(sqlite3 *db) { sqlite3_close_v2(db); }
int smith_exec(sqlite3 *db, const char *sql) { return sqlite3_exec(db, sql, NULL, NULL, NULL); }
uintptr_t smith_prepare(sqlite3 *db, const char *sql) {
    sqlite3_stmt *stmt = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, NULL) != SQLITE_OK) return 0;
    return (uintptr_t)stmt;
}

void smith_finalize(sqlite3_stmt *stmt) { sqlite3_finalize(stmt); }
int smith_step(sqlite3_stmt *stmt) { return sqlite3_step(stmt); }
int smith_reset(sqlite3_stmt *stmt) { return sqlite3_reset(stmt); }
int smith_params(sqlite3_stmt *stmt) { return sqlite3_bind_parameter_count(stmt); }
int smith_bind(sqlite3_stmt *stmt, int index, const char *value, size_t len) {
    return sqlite3_bind_text64(stmt, index, len ? value : "", len, SQLITE_TRANSIENT, SQLITE_UTF8);
}
int smith_null(sqlite3_stmt *stmt, int index) { return sqlite3_bind_null(stmt, index); }
int smith_number(sqlite3_stmt *stmt, int index, int64_t n) { return sqlite3_bind_int64(stmt, index, n); }
int smith_type(sqlite3_stmt *stmt, int index) { return sqlite3_column_type(stmt, index); }
int smith_columns(sqlite3_stmt *stmt) { return sqlite3_column_count(stmt); }
int64_t smith_integer(sqlite3_stmt *stmt, int index) { return sqlite3_column_int64(stmt, index); }

// A two-pass copy keeps SQLite-owned pointers on this side of the boundary.
size_t smith_copy(uintptr_t handle, int index, int kind, char *dest, size_t cap) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)handle;
    const char *src = kind == 2 ? sqlite3_errmsg((sqlite3 *)handle) :
                      kind == 1 ? sqlite3_column_name(stmt, index) :
                                  (const char *)sqlite3_column_text(stmt, index);
    if (!src) return 0;
    size_t len = kind ? strlen(src) : (size_t)sqlite3_column_bytes(stmt, index);
    if (len && len <= cap) memcpy(dest, src, len);
    return len;
}
