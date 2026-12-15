/*
 * bmad-ui Windows Job Object runner (x64)
 *
 * Reads one length-prefixed JSON config frame from stdin:
 *   [uint32_le byteLength][UTF-8 JSON bytes]
 *
 * Config fields:
 *   command: string (executable path or command name)
 *   args: string[]
 *   cwd: string | null
 *   env: object<string,string> | null   (null => inherit parent env)
 *   windowsHide: boolean
 *   stdin/stdout/stderr: "pipe" | "ignore"
 *   controlPipe: string | null (named pipe path for JS control channel)
 *
 * Behavior:
 * - Creates a Job Object with KILL_ON_JOB_CLOSE (no breakaway).
 * - Creates target process suspended, assigns to job, then resumes.
 * - Proxies stdio.
 * - Reports target exit over control pipe as: "exit:<code>\n".
 * - Accepts control commands from JS: "terminate\n" (terminate target only,
 *   keep job alive for grace/descendants) and "release\n" (allow helper to exit,
 *   closing job handle => kills remaining descendants).
 * - If no control client connects, holds job until it becomes empty.
 *
 * No shell parsing. No arguments from OS command line.
 */

#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

static void fatal_msg(const char *msg) {
    HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    DWORD written = 0;
    const char *prefix = "bmad-ui-job-runner: ";
    const char *suffix = "\r\n";
    char buf[512];
    size_t p = 0;
    size_t i = 0;
    for (i = 0; prefix[i] && p < sizeof(buf) - 2; i++) buf[p++] = prefix[i];
    for (i = 0; msg && msg[i] && p < sizeof(buf) - 3; i++) buf[p++] = msg[i];
    for (i = 0; suffix[i] && p < sizeof(buf); i++) buf[p++] = suffix[i];
    if (err && err != INVALID_HANDLE_VALUE) WriteFile(err, buf, (DWORD)p, &written, NULL);
    ExitProcess(1);
}

static void fatal(const char *msg) {
    char buf[512];
    DWORD err = GetLastError();
    /* Format: "<msg> (winerr=<n>)" */
    char num[32];
    DWORD n = err;
    int nd = 0;
    size_t p = 0;
    size_t i = 0;
    const char *mid = " (winerr=";
    const char *end = ")";
    if (n == 0) { num[nd++] = '0'; }
    else {
        char tmp[32];
        int t = 0;
        while (n > 0 && t < 31) { tmp[t++] = (char)('0' + (n % 10)); n /= 10; }
        while (t > 0) num[nd++] = tmp[--t];
    }
    num[nd] = '\0';
    for (i = 0; msg && msg[i] && p < sizeof(buf) - 32; i++) buf[p++] = msg[i];
    for (i = 0; mid[i] && p < sizeof(buf) - 16; i++) buf[p++] = mid[i];
    for (i = 0; num[i] && p < sizeof(buf) - 8; i++) buf[p++] = num[i];
    for (i = 0; end[i] && p < sizeof(buf) - 1; i++) buf[p++] = end[i];
    buf[p] = '\0';
    fatal_msg(buf);
}

static void *xmalloc(size_t n) {
    void *p = malloc(n ? n : 1);
    if (!p) fatal_msg("out of memory");
    return p;
}

static void *xrealloc(void *p, size_t n) {
    void *r = realloc(p, n ? n : 1);
    if (!r) fatal_msg("out of memory");
    return r;
}

static char *xstrdup(const char *s) {
    size_t n = strlen(s);
    char *r = (char *)xmalloc(n + 1);
    memcpy(r, s, n + 1);
    return r;
}

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} Buffer;

static void buf_append(Buffer *b, const char *data, size_t n) {
    if (b->len + n + 1 > b->cap) {
        size_t cap = b->cap < 64 ? 64 : b->cap * 2;
        while (cap < b->len + n + 1) cap *= 2;
        b->data = (char *)xrealloc(b->data, cap);
        b->cap = cap;
    }
    memcpy(b->data + b->len, data, n);
    b->len += n;
    b->data[b->len] = '\0';
}

static void buf_append_u16le(Buffer *b, unsigned v) {
    char bytes[2];
    bytes[0] = (char)(v & 0xff);
    bytes[1] = (char)((v >> 8) & 0xff);
    buf_append(b, bytes, 2);
}

static void buf_append_wchars(Buffer *b, const wchar_t *w, size_t count) {
    size_t i;
    for (i = 0; i < count; i++) buf_append_u16le(b, (unsigned)(uint16_t)w[i]);
}
static void buf_append_w(Buffer *b, wchar_t c) { buf_append_u16le(b, (unsigned)(uint16_t)c); }

typedef struct {
    char **items;
    size_t len;
    size_t cap;
} StringList;

static void list_push(StringList *l, char *value) {
    if (l->len + 1 > l->cap) {
        size_t cap = l->cap < 8 ? 8 : l->cap * 2;
        l->items = (char **)xrealloc(l->items, cap * sizeof(char *));
        l->cap = cap;
    }
    l->items[l->len++] = value;
}

static int read_full(HANDLE h, void *buf, DWORD n) {
    DWORD total = 0;
    unsigned char *p = (unsigned char *)buf;
    while (total < n) {
        DWORD got = 0;
        if (!ReadFile(h, p + total, n - total, &got, NULL)) return 0;
        if (got == 0) return 0;
        total += got;
    }
    return 1;
}

typedef struct {
    char *command;
    StringList args;
    char *cwd;
    StringList env; /* "K=V" UTF-8 entries */
    int env_set;
    char *stdin_mode;
    char *stdout_mode;
    char *stderr_mode;
    int windows_hide;
    char *control_pipe;
} Config;

static void skip_ws(const char **p) {
    while (**p == ' ' || **p == '\n' || **p == '\r' || **p == '\t') (*p)++;
}

static int parse_literal(const char **p, const char *lit) {
    size_t n = strlen(lit);
    if (strncmp(*p, lit, n) == 0) { *p += n; return 1; }
    return 0;
}

static uint32_t parse_hex4(const char **p) {
    uint32_t v = 0;
    int i;
    for (i = 0; i < 4; i++) {
        char c = **p;
        if (c >= '0' && c <= '9') v = (v << 4) | (uint32_t)(c - '0');
        else if (c >= 'a' && c <= 'f') v = (v << 4) | (uint32_t)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') v = (v << 4) | (uint32_t)(c - 'A' + 10);
        else fatal_msg("invalid \\u escape in config JSON");
        (*p)++;
    }
    return v;
}

static void append_utf8(Buffer *b, uint32_t cp) {
    char out[4];
    if (cp <= 0x7f) {
        out[0] = (char)cp;
        buf_append(b, out, 1);
    } else if (cp <= 0x7ff) {
        out[0] = (char)(0xc0 | (cp >> 6));
        out[1] = (char)(0x80 | (cp & 0x3f));
        buf_append(b, out, 2);
    } else if (cp <= 0xffff) {
        out[0] = (char)(0xe0 | (cp >> 12));
        out[1] = (char)(0x80 | ((cp >> 6) & 0x3f));
        out[2] = (char)(0x80 | (cp & 0x3f));
        buf_append(b, out, 3);
    } else {
        out[0] = (char)(0xf0 | (cp >> 18));
        out[1] = (char)(0x80 | ((cp >> 12) & 0x3f));
        out[2] = (char)(0x80 | ((cp >> 6) & 0x3f));
        out[3] = (char)(0x80 | (cp & 0x3f));
        buf_append(b, out, 4);
    }
}

static char *parse_string(const char **p) {
    Buffer b = {0};
    if (**p != '"') fatal_msg("expected JSON string");
    (*p)++;
    while (**p && **p != '"') {
        unsigned char c = (unsigned char)**p;
        if (c < 0x20) fatal_msg("control char in JSON string");
        if (c == '\\') {
            (*p)++;
            switch (**p) {
                case '"': buf_append(&b, "\"", 1); (*p)++; break;
                case '\\': buf_append(&b, "\\", 1); (*p)++; break;
                case '/': buf_append(&b, "/", 1); (*p)++; break;
                case 'b': buf_append(&b, "\b", 1); (*p)++; break;
                case 'f': buf_append(&b, "\f", 1); (*p)++; break;
                case 'n': buf_append(&b, "\n", 1); (*p)++; break;
                case 'r': buf_append(&b, "\r", 1); (*p)++; break;
                case 't': buf_append(&b, "\t", 1); (*p)++; break;
                case 'u': {
                    uint32_t cp;
                    (*p)++;
                    cp = parse_hex4(p);
                    if (cp >= 0xd800 && cp <= 0xdbff) {
                        uint32_t lo;
                        if ((*p)[0] != '\\' || (*p)[1] != 'u') fatal_msg("invalid surrogate pair");
                        (*p) += 2;
                        lo = parse_hex4(p);
                        if (lo < 0xdc00 || lo > 0xdfff) fatal_msg("invalid surrogate pair");
                        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
                    }
                    append_utf8(&b, cp);
                    break;
                }
                default: fatal_msg("invalid JSON escape");
            }
        } else {
            char ch = (char)c;
            buf_append(&b, &ch, 1);
            (*p)++;
        }
    }
    if (**p != '"') fatal_msg("unterminated JSON string");
    (*p)++;
    if (!b.data) b.data = xstrdup("");
    return b.data;
}

static void skip_value(const char **p);
static void skip_array(const char **p) {
    (*p)++;
    skip_ws(p);
    if (**p == ']') { (*p)++; return; }
    for (;;) {
        skip_ws(p);
        skip_value(p);
        skip_ws(p);
        if (**p == ',') { (*p)++; continue; }
        if (**p == ']') { (*p)++; return; }
        fatal_msg("invalid JSON array in config");
    }
}
static void skip_object(const char **p) {
    (*p)++;
    skip_ws(p);
    if (**p == '}') { (*p)++; return; }
    for (;;) {
        char *k;
        skip_ws(p);
        k = parse_string(p);
        free(k);
        skip_ws(p);
        if (**p != ':') fatal_msg("expected ':' in JSON object");
        (*p)++;
        skip_ws(p);
        skip_value(p);
        skip_ws(p);
        if (**p == ',') { (*p)++; continue; }
        if (**p == '}') { (*p)++; return; }
        fatal_msg("invalid JSON object in config");
    }
}
static void skip_value(const char **p) {
    skip_ws(p);
    if (**p == '"') { char *s = parse_string(p); free(s); return; }
    if (**p == '[') { skip_array(p); return; }
    if (**p == '{') { skip_object(p); return; }
    if (parse_literal(p, "true")) return;
    if (parse_literal(p, "false")) return;
    if (parse_literal(p, "null")) return;
    if (**p == '-' || (**p >= '0' && **p <= '9')) {
        if (**p == '-') (*p)++;
        while (**p >= '0' && **p <= '9') (*p)++;
        if (**p == '.') { (*p)++; while (**p >= '0' && **p <= '9') (*p)++; }
        if (**p == 'e' || **p == 'E') {
            (*p)++;
            if (**p == '+' || **p == '-') (*p)++;
            while (**p >= '0' && **p <= '9') (*p)++;
        }
        return;
    }
    fatal_msg("invalid JSON value in config");
}

static void parse_string_array(const char **p, StringList *out) {
    skip_ws(p);
    if (**p != '[') fatal_msg("expected JSON array");
    (*p)++;
    skip_ws(p);
    if (**p == ']') { (*p)++; return; }
    for (;;) {
        char *item;
        skip_ws(p);
        item = parse_string(p);
        list_push(out, item);
        skip_ws(p);
        if (**p == ',') { (*p)++; continue; }
        if (**p == ']') { (*p)++; return; }
        fatal_msg("invalid JSON string array");
    }
}

static void parse_env(const char **p, StringList *out) {
    skip_ws(p);
    if (**p == '[') {
        parse_string_array(p, out);
        return;
    }
    if (**p == '{') {
        (*p)++;
        skip_ws(p);
        if (**p == '}') { (*p)++; return; }
        for (;;) {
            char *k;
            char *v;
            Buffer entry = {0};
            skip_ws(p);
            k = parse_string(p);
            skip_ws(p);
            if (**p != ':') fatal_msg("expected ':' in env object");
            (*p)++;
            skip_ws(p);
            v = parse_string(p);
            buf_append(&entry, k, strlen(k));
            buf_append(&entry, "=", 1);
            buf_append(&entry, v, strlen(v));
            list_push(out, entry.data);
            free(k);
            free(v);
            skip_ws(p);
            if (**p == ',') { (*p)++; continue; }
            if (**p == '}') { (*p)++; return; }
            fatal_msg("invalid env object");
        }
    }
    fatal_msg("expected env array or object");
}

static void parse_config(const char *json, Config *cfg) {
    const char *p = json;
    skip_ws(&p);
    if (*p != '{') fatal_msg("config must be a JSON object");
    p++;
    skip_ws(&p);
    if (*p == '}') return;
    for (;;) {
        char *key;
        skip_ws(&p);
        key = parse_string(&p);
        skip_ws(&p);
        if (*p != ':') fatal_msg("expected ':' in config object");
        p++;
        skip_ws(&p);
        if (strcmp(key, "command") == 0) cfg->command = parse_string(&p);
        else if (strcmp(key, "args") == 0) parse_string_array(&p, &cfg->args);
        else if (strcmp(key, "cwd") == 0) {
            if (parse_literal(&p, "null")) { free(cfg->cwd); cfg->cwd = NULL; }
            else cfg->cwd = parse_string(&p);
        } else if (strcmp(key, "env") == 0) {
            if (parse_literal(&p, "null")) { cfg->env_set = 0; }
            else { cfg->env_set = 1; parse_env(&p, &cfg->env); }
        } else if (strcmp(key, "windowsHide") == 0) {
            if (parse_literal(&p, "true")) cfg->windows_hide = 1;
            else if (parse_literal(&p, "false")) cfg->windows_hide = 0;
            else fatal_msg("windowsHide must be boolean");
        } else if (strcmp(key, "stdin") == 0) cfg->stdin_mode = parse_string(&p);
        else if (strcmp(key, "stdout") == 0) cfg->stdout_mode = parse_string(&p);
        else if (strcmp(key, "stderr") == 0) cfg->stderr_mode = parse_string(&p);
        else if (strcmp(key, "controlPipe") == 0) {
            if (parse_literal(&p, "null")) { free(cfg->control_pipe); cfg->control_pipe = NULL; }
            else cfg->control_pipe = parse_string(&p);
        } else skip_value(&p);
        free(key);
        skip_ws(&p);
        if (*p == ',') { p++; continue; }
        if (*p == '}') { p++; return; }
        fatal_msg("invalid config object");
    }
}

static wchar_t *utf8_to_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    wchar_t *w;
    if (n <= 0) fatal("MultiByteToWideChar failed");
    w = (wchar_t *)xmalloc((size_t)n * sizeof(wchar_t));
    if (MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n) <= 0) fatal("MultiByteToWideChar failed");
    return w;
}

static void append_quoted_arg_utf8(Buffer *out, const char *arg) {
    size_t len = strlen(arg);
    int needs_quote = 0;
    size_t i;
    for (i = 0; i < len; i++) {
        char c = arg[i];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '"' || len == 0) { needs_quote = 1; break; }
    }
    if (len == 0) needs_quote = 1;
    if (!needs_quote) {
        buf_append(out, arg, len);
        return;
    }
    buf_append(out, "\"", 1);
    i = 0;
    while (i < len) {
        size_t bs = 0;
        while (i < len && arg[i] == '\\') { bs++; i++; }
        if (i == len) {
            size_t k;
            for (k = 0; k < bs * 2; k++) buf_append(out, "\\", 1);
            break;
        } else if (arg[i] == '"') {
            size_t k;
            for (k = 0; k < bs * 2 + 1; k++) buf_append(out, "\\", 1);
            buf_append(out, "\"", 1);
            i++;
        } else {
            size_t k;
            for (k = 0; k < bs; k++) buf_append(out, "\\", 1);
            buf_append(out, &arg[i], 1);
            i++;
        }
    }
    buf_append(out, "\"", 1);
}

static wchar_t *build_command_line(const Config *cfg) {
    Buffer u8 = {0};
    wchar_t *w;
    size_t i;
    append_quoted_arg_utf8(&u8, cfg->command);
    for (i = 0; i < cfg->args.len; i++) {
        buf_append(&u8, " ", 1);
        append_quoted_arg_utf8(&u8, cfg->args.items[i]);
    }
    if (!u8.data) u8.data = xstrdup("");
    w = utf8_to_wide(u8.data);
    free(u8.data);
    return w;
}

static int wide_ieq(const wchar_t *a, const wchar_t *b) {
    while (*a && *b) {
        wchar_t ca = *a;
        wchar_t cb = *b;
        if (ca >= L'A' && ca <= L'Z') ca = (wchar_t)(ca - L'A' + L'a');
        if (cb >= L'A' && cb <= L'Z') cb = (wchar_t)(cb - L'A' + L'a');
        if (ca != cb) return 0;
        a++;
        b++;
    }
    return *a == *b;
}

static int wide_icmp(const wchar_t *a, const wchar_t *b) {
    while (*a && *b) {
        wchar_t ca = *a;
        wchar_t cb = *b;
        if (ca >= L'A' && ca <= L'Z') ca = (wchar_t)(ca - L'A' + L'a');
        if (cb >= L'A' && cb <= L'Z') cb = (wchar_t)(cb - L'A' + L'a');
        if (ca != cb) return (ca < cb) ? -1 : 1;
        a++;
        b++;
    }
    if (*a == *b) return 0;
    return (*a < *b) ? -1 : 1;
}

static wchar_t *build_environment_block(const StringList *env) {
    /* Windows Unicode environment block: "K=V\0K2=V2\0\0".
     * Dedupe case-insensitively (last wins) and sort case-insensitively by key.
     * Windows env names are case-insensitive. */
    typedef struct { wchar_t *k; wchar_t *v; } EnvKV;
    EnvKV *entries = NULL;
    size_t count = 0;
    size_t cap = 0;
    size_t i;
    wchar_t *block;
    wchar_t *cursor;
    size_t total_wchars = 1;

    for (i = 0; i < env->len; i++) {
        const char *item = env->items[i];
        const char *eq = strchr(item, '=');
        size_t klen_u8 = eq ? (size_t)(eq - item) : strlen(item);
        const char *vstr = eq ? (eq + 1) : "";
        int kn = MultiByteToWideChar(CP_UTF8, 0, item, (int)klen_u8, NULL, 0);
        int vn = MultiByteToWideChar(CP_UTF8, 0, vstr, -1, NULL, 0);
        wchar_t *k;
        wchar_t *v;
        size_t j;
        int replaced = 0;
        if (kn <= 0 || vn <= 0) fatal("MultiByteToWideChar failed for env");
        k = (wchar_t *)xmalloc(((size_t)kn + 1) * sizeof(wchar_t));
        v = (wchar_t *)xmalloc((size_t)vn * sizeof(wchar_t));
        if (MultiByteToWideChar(CP_UTF8, 0, item, (int)klen_u8, k, kn) <= 0) fatal("MultiByteToWideChar failed for env");
        k[kn] = L'\0';
        if (MultiByteToWideChar(CP_UTF8, 0, vstr, -1, v, vn) <= 0) fatal("MultiByteToWideChar failed for env");

        for (j = 0; j < count; j++) {
            if (wide_ieq(entries[j].k, k)) {
                free(entries[j].k);
                free(entries[j].v);
                entries[j].k = k;
                entries[j].v = v;
                replaced = 1;
                break;
            }
        }
        if (!replaced) {
            if (count + 1 > cap) {
                size_t new_cap = cap < 16 ? 16 : cap * 2;
                EnvKV *next = (EnvKV *)realloc(entries, new_cap * sizeof(EnvKV));
                if (!next) fatal("out of memory");
                entries = next;
                cap = new_cap;
            }
            entries[count].k = k;
            entries[count].v = v;
            count++;
        }
    }

    /* Insertion sort by key (case-insensitive). */
    for (i = 1; i < count; i++) {
        EnvKV item = entries[i];
        size_t j = i;
        while (j > 0 && wide_icmp(entries[j - 1].k, item.k) > 0) {
            entries[j] = entries[j - 1];
            j--;
        }
        entries[j] = item;
    }

    if (count == 0) {
        block = (wchar_t *)xmalloc(2 * sizeof(wchar_t));
        block[0] = L'\0';
        block[1] = L'\0';
        free(entries);
        return block;
    }

    for (i = 0; i < count; i++) {
        total_wchars += wcslen(entries[i].k) + 1 + wcslen(entries[i].v) + 1;
    }
    block = (wchar_t *)xmalloc(total_wchars * sizeof(wchar_t));
    cursor = block;
    for (i = 0; i < count; i++) {
        size_t klen = wcslen(entries[i].k);
        size_t vlen = wcslen(entries[i].v);
        memcpy(cursor, entries[i].k, klen * sizeof(wchar_t));
        cursor += klen;
        *cursor++ = L'=';
        memcpy(cursor, entries[i].v, vlen * sizeof(wchar_t));
        cursor += vlen;
        *cursor++ = L'\0';
        free(entries[i].k);
        free(entries[i].v);
    }
    *cursor = L'\0';
    free(entries);
    return block;
}

static void set_inheritable(HANDLE h, BOOL inherit) {
    if (!SetHandleInformation(h, HANDLE_FLAG_INHERIT, inherit ? HANDLE_FLAG_INHERIT : 0)) {
        fatal("SetHandleInformation failed");
    }
}

static void make_pipe(HANDLE *read_out, HANDLE *write_out, BOOL read_inherit, BOOL write_inherit) {
    SECURITY_ATTRIBUTES sa;
    HANDLE r = NULL;
    HANDLE w = NULL;
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    sa.lpSecurityDescriptor = NULL;
    if (!CreatePipe(&r, &w, &sa, 0)) fatal("CreatePipe failed");
    set_inheritable(r, read_inherit);
    set_inheritable(w, write_inherit);
    *read_out = r;
    *write_out = w;
}

typedef struct {
    HANDLE read_handle;
    HANDLE write_handle;
} ProxyArgs;

static DWORD WINAPI proxy_thread(LPVOID param) {
    ProxyArgs *args = (ProxyArgs *)param;
    unsigned char buf[16384];
    for (;;) {
        DWORD got = 0;
        DWORD written_total = 0;
        BOOL ok = ReadFile(args->read_handle, buf, sizeof(buf), &got, NULL);
        if (!ok || got == 0) break;
        while (written_total < got) {
            DWORD wrote = 0;
            if (!WriteFile(args->write_handle, buf + written_total, got - written_total, &wrote, NULL)) {
                goto done;
            }
            if (wrote == 0) goto done;
            written_total += wrote;
        }
    }
done:
    CloseHandle(args->write_handle);
    CloseHandle(args->read_handle);
    free(args);
    return 0;
}

static HANDLE start_proxy(HANDLE read_handle, HANDLE write_handle) {
    ProxyArgs *args = (ProxyArgs *)xmalloc(sizeof(ProxyArgs));
    HANDLE t;
    args->read_handle = read_handle;
    args->write_handle = write_handle;
    t = CreateThread(NULL, 0, proxy_thread, args, 0, NULL);
    if (!t) fatal("CreateThread failed");
    return t;
}

static int is_mode(const char *value, const char *expected) {
    return value && strcmp(value, expected) == 0;
}

static HANDLE open_nul(BOOL read_access, SECURITY_ATTRIBUTES *sa) {
    HANDLE h = CreateFileW(
        L"NUL",
        read_access ? GENERIC_READ : GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        sa,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    if (h == INVALID_HANDLE_VALUE) fatal("CreateFileW(NUL) failed");
    return h;
}

typedef struct {
    wchar_t *pipe_name;
    HANDLE pipe;              /* owned by main thread once connected */
    HANDLE connected_event;
    HANDLE stop_event;
} ControlArgs;

static DWORD WINAPI control_connect_thread(LPVOID param) {
    ControlArgs *args = (ControlArgs *)param;
    HANDLE pipe = CreateNamedPipeW(
        args->pipe_name,
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
        1,
        4096,
        4096,
        0,
        NULL
    );
    OVERLAPPED ov;
    HANDLE wait_handles[2];
    DWORD wait_result;

    if (pipe == INVALID_HANDLE_VALUE) {
        args->pipe = INVALID_HANDLE_VALUE;
        SetEvent(args->connected_event);
        return 0;
    }
    memset(&ov, 0, sizeof(ov));
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) {
        CloseHandle(pipe);
        args->pipe = INVALID_HANDLE_VALUE;
        SetEvent(args->connected_event);
        return 0;
    }

    if (!ConnectNamedPipe(pipe, &ov)) {
        DWORD err = GetLastError();
        if (err == ERROR_PIPE_CONNECTED) {
            /* connected */
        } else if (err == ERROR_IO_PENDING) {
            wait_handles[0] = ov.hEvent;
            wait_handles[1] = args->stop_event;
            wait_result = WaitForMultipleObjects(2, wait_handles, FALSE, INFINITE);
            if (wait_result != WAIT_OBJECT_0) {
                CancelIoEx(pipe, &ov);
                { DWORD dummy2 = 0; GetOverlappedResult(pipe, &ov, &dummy2, TRUE); }
                CloseHandle(ov.hEvent);
                CloseHandle(pipe);
                args->pipe = INVALID_HANDLE_VALUE;
                SetEvent(args->connected_event);
                return 0;
            }
            {
                DWORD dummy = 0;
                if (!GetOverlappedResult(pipe, &ov, &dummy, FALSE)) {
                    CloseHandle(ov.hEvent);
                    CloseHandle(pipe);
                    args->pipe = INVALID_HANDLE_VALUE;
                    SetEvent(args->connected_event);
                    return 0;
                }
            }
        } else {
            CloseHandle(ov.hEvent);
            CloseHandle(pipe);
            args->pipe = INVALID_HANDLE_VALUE;
            SetEvent(args->connected_event);
            return 0;
        }
    }

    /* Connected. Publish pipe to main; thread exits and never touches pipe. */
    CloseHandle(ov.hEvent);
    args->pipe = pipe;
    SetEvent(args->connected_event);
    return 0;
}

static void write_pipe_message(HANDLE pipe, const char *msg, DWORD len) {
    OVERLAPPED ov;
    HANDLE ev;
    DWORD written = 0;
    if (pipe == NULL || pipe == INVALID_HANDLE_VALUE) return;
    ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ev) return;
    memset(&ov, 0, sizeof(ov));
    ov.hEvent = ev;
    if (!WriteFile(pipe, msg, len, &written, &ov)) {
        DWORD err = GetLastError();
        if (err == ERROR_IO_PENDING) {
            DWORD wr = WaitForSingleObject(ev, 5000);
            if (wr == WAIT_OBJECT_0) {
                GetOverlappedResult(pipe, &ov, &written, FALSE);
            } else {
                CancelIoEx(pipe, &ov);
                GetOverlappedResult(pipe, &ov, &written, TRUE);
            }
        }
    }
    CloseHandle(ev);
}

static void write_control_message(HANDLE pipe, DWORD exit_code) {
    char msg[128];
    char num[32];
    DWORD n = exit_code;
    int nd = 0;
    int pos = 0;
    const char *prefix = "exit:";
    const char *suffix = "\n";
    size_t i;
    if (pipe == NULL || pipe == INVALID_HANDLE_VALUE) return;
    if (n == 0) { num[nd++] = '0'; }
    else {
        char tmp[32];
        int t = 0;
        while (n > 0 && t < 31) { tmp[t++] = (char)('0' + (n % 10)); n /= 10; }
        while (t > 0) num[nd++] = tmp[--t];
    }
    num[nd] = '\0';
    for (i = 0; prefix[i]; i++) msg[pos++] = prefix[i];
    for (i = 0; num[i]; i++) msg[pos++] = num[i];
    for (i = 0; suffix[i]; i++) msg[pos++] = suffix[i];
    write_pipe_message(pipe, msg, (DWORD)pos);
}

static void write_spawn_error(HANDLE pipe, DWORD winerr) {
    char msg[128];
    char num[32];
    DWORD n = winerr;
    int nd = 0;
    int pos = 0;
    const char *prefix = "spawn_error:";
    const char *suffix = "\n";
    size_t i;
    if (pipe == NULL || pipe == INVALID_HANDLE_VALUE) return;
    if (n == 0) { num[nd++] = '0'; }
    else {
        char tmp[32];
        int t = 0;
        while (n > 0 && t < 31) { tmp[t++] = (char)('0' + (n % 10)); n /= 10; }
        while (t > 0) num[nd++] = tmp[--t];
    }
    num[nd] = '\0';
    for (i = 0; prefix[i]; i++) msg[pos++] = prefix[i];
    for (i = 0; num[i]; i++) msg[pos++] = num[i];
    for (i = 0; suffix[i]; i++) msg[pos++] = suffix[i];
    write_pipe_message(pipe, msg, (DWORD)pos);
}

static DWORD map_spawn_failure_exit_code(DWORD winerr) {
    if (winerr == ERROR_FILE_NOT_FOUND || winerr == ERROR_PATH_NOT_FOUND) return 127;
    if (winerr == ERROR_ACCESS_DENIED) return 126;
    return 1;
}

typedef struct ControlReaderArgs {
    HANDLE pipe;
    HANDLE target_process;
    HANDLE release_event;
} ControlReaderArgs;

static DWORD WINAPI control_reader_thread(LPVOID param) {
    ControlReaderArgs *args = (ControlReaderArgs *)param;
    char buf[256];
    char linebuf[256];
    size_t line_len = 0;
    OVERLAPPED ov;
    HANDLE ev = CreateEventW(NULL, TRUE, FALSE, NULL);

    if (!ev) {
        SetEvent(args->release_event);
        return 0;
    }
    memset(&ov, 0, sizeof(ov));
    ov.hEvent = ev;

    for (;;) {
        DWORD got = 0;
        DWORD bi;
        BOOL ok;
        ResetEvent(ev);
        ok = ReadFile(args->pipe, buf, sizeof(buf), NULL, &ov);
        if (!ok) {
            DWORD err = GetLastError();
            if (err == ERROR_IO_PENDING) {
                DWORD wr = WaitForSingleObject(ev, INFINITE);
                if (wr != WAIT_OBJECT_0) {
                    CancelIoEx(args->pipe, &ov);
                    GetOverlappedResult(args->pipe, &ov, &got, TRUE);
                    break;
                }
                if (!GetOverlappedResult(args->pipe, &ov, &got, FALSE)) break;
            } else {
                break;
            }
        } else {
            if (!GetOverlappedResult(args->pipe, &ov, &got, FALSE)) break;
        }
        if (got == 0) break;
        for (bi = 0; bi < got; bi++) {
            char c = (char)buf[bi];
            if (c == '\n' || c == '\r') {
                if (line_len > 0) {
                    linebuf[line_len] = '\0';
                    if (strcmp(linebuf, "terminate") == 0) {
                        /* Graceful/forced target termination requested by JS.
                         * Terminate target process only; do NOT close job. */
                        TerminateProcess(args->target_process, 1);
                    } else if (strcmp(linebuf, "release") == 0) {
                        SetEvent(args->release_event);
                        CloseHandle(ev);
                        return 0;
                    }
                    line_len = 0;
                }
            } else if (line_len + 1 < sizeof(linebuf)) {
                linebuf[line_len++] = c;
            }
        }
    }

    /* Disconnect/error also means release. */
    CloseHandle(ev);
    SetEvent(args->release_event);
    return 0;
}

static int job_is_empty(HANDLE job) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION bai;
    DWORD ret_len = 0;
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &bai, sizeof(bai), &ret_len)) {
        return 1; /* cannot query: treat as empty to avoid leaking holder */
    }
    return bai.ActiveProcesses == 0 ? 1 : 0;
}

static void wait_for_job_empty(HANDLE job) {
    while (!job_is_empty(job)) {
        Sleep(100);
    }
}

static void wait_for_release_or_job_empty(HANDLE job, HANDLE release_event) {
    /*
     * Connected control mode: JS may release explicitly (disconnect/release msg)
     * OR the job may become empty after target exit (normal case, no lingering
     * descendants). Exit on either to avoid leaking the helper/job holder.
     */
    for (;;) {
        DWORD wr = WaitForSingleObject(release_event, 100);
        if (wr == WAIT_OBJECT_0) return;
        if (job_is_empty(job)) return;
    }
}

int main(void) {
    HANDLE stdin_h = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE stdout_h = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE stderr_h = GetStdHandle(STD_ERROR_HANDLE);
    unsigned char len_buf[4];
    DWORD config_len = 0;
    char *config_json = NULL;
    Config cfg;
    HANDLE job = NULL;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
    SECURITY_ATTRIBUTES inherit_sa;
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    wchar_t *cmdline = NULL;
    wchar_t *cwd_w = NULL;
    wchar_t *env_block = NULL;
    HANDLE child_stdin_read = NULL;
    HANDLE child_stdin_write = NULL;
    HANDLE child_stdout_read = NULL;
    HANDLE child_stdout_write = NULL;
    HANDLE child_stderr_read = NULL;
    HANDLE child_stderr_write = NULL;
    DWORD exit_code = 1;
    ControlArgs control;
    HANDLE control_thread = NULL;
    HANDLE control_reader = NULL;
    HANDLE release_event = NULL;
    ControlReaderArgs *reader_args = NULL;
    HANDLE stdout_proxy = NULL;
    HANDLE stderr_proxy = NULL;
    int control_enabled = 0;
    int control_connected = 0;

    memset(&cfg, 0, sizeof(cfg));
    memset(&control, 0, sizeof(control));
    control.pipe = INVALID_HANDLE_VALUE;
    cfg.windows_hide = 1;
    cfg.stdin_mode = xstrdup("pipe");
    cfg.stdout_mode = xstrdup("pipe");
    cfg.stderr_mode = xstrdup("pipe");

    if (!read_full(stdin_h, len_buf, 4)) fatal_msg("failed to read config length");
    config_len = (DWORD)len_buf[0] | ((DWORD)len_buf[1] << 8) | ((DWORD)len_buf[2] << 16) | ((DWORD)len_buf[3] << 24);
    if (config_len == 0 || config_len > 16 * 1024 * 1024) fatal_msg("invalid config length");
    config_json = (char *)xmalloc((size_t)config_len + 1);
    if (!read_full(stdin_h, config_json, config_len)) fatal_msg("failed to read config payload");
    config_json[config_len] = '\0';
    parse_config(config_json, &cfg);
    if (!cfg.command || cfg.command[0] == '\0') fatal_msg("config.command is required");

    /* Optional control pipe: create server and accept JS client asynchronously. */
    if (cfg.control_pipe && cfg.control_pipe[0] != '\0') {
        control_enabled = 1;
        control.pipe_name = utf8_to_wide(cfg.control_pipe);
        control.connected_event = CreateEventW(NULL, TRUE, FALSE, NULL);
        control.stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
        release_event = CreateEventW(NULL, TRUE, FALSE, NULL);
        if (!control.connected_event || !control.stop_event || !release_event) fatal("CreateEventW failed");
        control_thread = CreateThread(NULL, 0, control_connect_thread, &control, 0, NULL);
        if (!control_thread) fatal("CreateThread(control) failed");
    }

    /* Job Object: KILL_ON_JOB_CLOSE, no breakaway. */
    job = CreateJobObjectW(NULL, NULL);
    if (!job) fatal("CreateJobObjectW failed");
    memset(&jeli, 0, sizeof(jeli));
    jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
        fatal("SetInformationJobObject failed");
    }

    inherit_sa.nLength = sizeof(inherit_sa);
    inherit_sa.bInheritHandle = TRUE;
    inherit_sa.lpSecurityDescriptor = NULL;

    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags |= STARTF_USESTDHANDLES;

    /* stdin */
    if (is_mode(cfg.stdin_mode, "ignore")) {
        child_stdin_read = open_nul(TRUE, &inherit_sa);
        child_stdin_write = NULL;
    } else {
        make_pipe(&child_stdin_read, &child_stdin_write, TRUE, FALSE);
    }
    si.hStdInput = child_stdin_read;

    /* stdout */
    if (is_mode(cfg.stdout_mode, "ignore")) {
        child_stdout_write = open_nul(FALSE, &inherit_sa);
        child_stdout_read = NULL;
    } else {
        make_pipe(&child_stdout_read, &child_stdout_write, FALSE, TRUE);
    }
    si.hStdOutput = child_stdout_write;

    /* stderr */
    if (is_mode(cfg.stderr_mode, "ignore")) {
        child_stderr_write = open_nul(FALSE, &inherit_sa);
        child_stderr_read = NULL;
    } else {
        make_pipe(&child_stderr_read, &child_stderr_write, FALSE, TRUE);
    }
    si.hStdError = child_stderr_write;

    cmdline = build_command_line(&cfg);
    if (cfg.cwd) cwd_w = utf8_to_wide(cfg.cwd);
    if (cfg.env_set) env_block = build_environment_block(&cfg.env);

    memset(&pi, 0, sizeof(pi));
    {
        DWORD flags = CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
        /* Breakaway is intentionally NOT set. */
        if (cfg.windows_hide) flags |= CREATE_NO_WINDOW;
        if (!CreateProcessW(
                NULL,
                cmdline,
                NULL,
                NULL,
                TRUE,
                flags,
                env_block,
                cwd_w,
                &si,
                &pi)) {
            DWORD spawn_err = GetLastError();
            /* Best effort: report spawn failure over control pipe so JS can emit
             * a real spawn error (e.g. ENOENT) instead of a generic exit 1. */
            if (control_enabled) {
                DWORD connect_wait = WaitForSingleObject(control.connected_event, 30000);
                if (connect_wait == WAIT_OBJECT_0 && control.pipe != INVALID_HANDLE_VALUE) {
                    write_spawn_error(control.pipe, spawn_err);
                    FlushFileBuffers(control.pipe);
                    /* Give JS a moment to read before we close the pipe. */
                    Sleep(50);
                    CancelIoEx(control.pipe, NULL);
                    CloseHandle(control.pipe);
                    control.pipe = INVALID_HANDLE_VALUE;
                } else {
                    SetEvent(control.stop_event);
                    if (control_thread) {
                        DWORD jw = WaitForSingleObject(control_thread, 5000);
                        if (jw == WAIT_OBJECT_0 || jw == WAIT_TIMEOUT) {
                            /* On timeout, avoid freeing shared resources; process exits. */
                        }
                        if (jw == WAIT_OBJECT_0) {
                            CloseHandle(control_thread);
                            control_thread = NULL;
                        }
                    }
                    if (control.pipe != INVALID_HANDLE_VALUE) {
                        CloseHandle(control.pipe);
                        control.pipe = INVALID_HANDLE_VALUE;
                    }
                }
                if (control.connected_event) { CloseHandle(control.connected_event); control.connected_event = NULL; }
                if (control.stop_event) { CloseHandle(control.stop_event); control.stop_event = NULL; }
                if (release_event) { CloseHandle(release_event); release_event = NULL; }
                /* Intentionally do not free pipe_name/control_thread on timeout path. */
            }
            if (child_stdin_read) CloseHandle(child_stdin_read);
            if (child_stdin_write) CloseHandle(child_stdin_write);
            if (child_stdout_read) CloseHandle(child_stdout_read);
            if (child_stdout_write) CloseHandle(child_stdout_write);
            if (child_stderr_read) CloseHandle(child_stderr_read);
            if (child_stderr_write) CloseHandle(child_stderr_write);
            if (job) CloseHandle(job);
            ExitProcess(map_spawn_failure_exit_code(spawn_err));
        }
    }

    /* Assign before resume (atomic from cleanup perspective). */
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        fatal("AssignProcessToJobObject failed");
    }

    if (ResumeThread(pi.hThread) == (DWORD)-1) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        fatal("ResumeThread failed");
    }

    CloseHandle(pi.hThread);
    if (child_stdin_read) CloseHandle(child_stdin_read);
    if (child_stdout_write) CloseHandle(child_stdout_write);
    if (child_stderr_write) CloseHandle(child_stderr_write);

    /* Proxies: helper stdin(after config)->target stdin, target stdout/stderr->helper stdio. */
    if (child_stdin_write) {
        HANDLE stdin_proxy = start_proxy(stdin_h, child_stdin_write);
        /* stdin proxy may block on parent input; do not join on shutdown. */
        CloseHandle(stdin_proxy);
    }
    if (child_stdout_read) {
        stdout_proxy = start_proxy(child_stdout_read, stdout_h);
    }
    if (child_stderr_read) {
        stderr_proxy = start_proxy(child_stderr_read, stderr_h);
    }

    /* If a control client connects while target runs, read commands so JS can
     * request graceful target termination during the grace window. */
    if (control_enabled) {
        DWORD connect_wait = WaitForSingleObject(control.connected_event, 30000);
        if (connect_wait == WAIT_OBJECT_0 && control.pipe != INVALID_HANDLE_VALUE) {
            control_connected = 1;
            reader_args = (ControlReaderArgs *)xmalloc(sizeof(ControlReaderArgs));
            reader_args->pipe = control.pipe;
            reader_args->target_process = pi.hProcess;
            reader_args->release_event = release_event;
            control_reader = CreateThread(NULL, 0, control_reader_thread, reader_args, 0, NULL);
            if (!control_reader) {
                /* No reader means we cannot honor terminate/release; treat as no-control. */
                control_connected = 0;
                CloseHandle(control.pipe);
                control.pipe = INVALID_HANDLE_VALUE;
                free(reader_args);
                reader_args = NULL;
            }
        } else {
            /* No client connected (timeout/failure). Stop connect thread and own pipe cleanup. */
            SetEvent(control.stop_event);
            if (control_thread) {
                DWORD jw = WaitForSingleObject(control_thread, 5000);
                if (jw == WAIT_OBJECT_0) {
                    CloseHandle(control_thread);
                    control_thread = NULL;
                }
                /* On timeout, keep handle/name allocated; process cleanup at exit. */
            }
            if (control.pipe != INVALID_HANDLE_VALUE) {
                CloseHandle(control.pipe);
                control.pipe = INVALID_HANDLE_VALUE;
            }
            /* connected_event already signaled by connect thread in all paths. */
        }
    }

    /* Wait for target exit. Terminate requests are handled by reader thread. */
    WaitForSingleObject(pi.hProcess, INFINITE);
    if (!GetExitCodeProcess(pi.hProcess, &exit_code)) {
        exit_code = 1;
    }

    /* Report target exit to JS holder (best effort). */
    if (control_connected && control.pipe != INVALID_HANDLE_VALUE) {
        write_control_message(control.pipe, exit_code);
    }

    /* Hold the job open until release or until job becomes empty.
     * Connected mode must also exit when job is empty: normal target exit with
     * no lingering descendants should not leak the helper/holder indefinitely. */
    if (control_connected) {
        wait_for_release_or_job_empty(job, release_event);
    } else {
        /* No control client: hold only while job has active descendants. */
        wait_for_job_empty(job);
    }

    /* Cleanup control. Close pipe to unblock reader, then join threads.
     * Only free shared resources after a successful join to avoid UAF if a wait
     * times out. */
    if (control_enabled) {
        int reader_joined = 1;
        int connect_joined = 1;
        if (control.stop_event) SetEvent(control.stop_event);
        if (control.pipe != INVALID_HANDLE_VALUE) {
            CancelIoEx(control.pipe, NULL);
            CloseHandle(control.pipe);
            control.pipe = INVALID_HANDLE_VALUE;
        }
        if (control_reader) {
            DWORD jw = WaitForSingleObject(control_reader, 5000);
            if (jw == WAIT_OBJECT_0) {
                CloseHandle(control_reader);
                control_reader = NULL;
            } else {
                reader_joined = 0;
            }
        }
        if (control_thread) {
            DWORD jw = WaitForSingleObject(control_thread, 5000);
            if (jw == WAIT_OBJECT_0) {
                CloseHandle(control_thread);
                control_thread = NULL;
            } else {
                connect_joined = 0;
            }
        }
        if (control.connected_event) { CloseHandle(control.connected_event); control.connected_event = NULL; }
        if (control.stop_event) { CloseHandle(control.stop_event); control.stop_event = NULL; }
        if (release_event) { CloseHandle(release_event); release_event = NULL; }
        if (reader_joined && reader_args) { free(reader_args); reader_args = NULL; }
        if (connect_joined && control.pipe_name) { free(control.pipe_name); control.pipe_name = NULL; }
        /* On timeout, intentionally leak handle/args; process is exiting. */
    } else {
        if (release_event) { CloseHandle(release_event); release_event = NULL; }
    }

    CloseHandle(pi.hProcess);
    CloseHandle(job);

    /* Join stdout/stderr proxies so tail output is drained before helper exit.
     * Bounded wait avoids hanging forced shutdown if a pipe never drains. */
    if (stdout_proxy) {
        DWORD jw = WaitForSingleObject(stdout_proxy, 5000);
        if (jw == WAIT_OBJECT_0) {
            CloseHandle(stdout_proxy);
            stdout_proxy = NULL;
        }
        /* On timeout, intentionally leak handle; process is exiting. */
    }
    if (stderr_proxy) {
        DWORD jw = WaitForSingleObject(stderr_proxy, 5000);
        if (jw == WAIT_OBJECT_0) {
            CloseHandle(stderr_proxy);
            stderr_proxy = NULL;
        }
        /* On timeout, intentionally leak handle; process is exiting. */
    }

    /* Free config */
    free(cfg.command);
    {
        size_t i;
        for (i = 0; i < cfg.args.len; i++) free(cfg.args.items[i]);
        free(cfg.args.items);
        for (i = 0; i < cfg.env.len; i++) free(cfg.env.items[i]);
        free(cfg.env.items);
    }
    free(cfg.cwd);
    free(cfg.stdin_mode);
    free(cfg.stdout_mode);
    free(cfg.stderr_mode);
    free(cfg.control_pipe);
    free(config_json);
    free(cmdline);
    free(cwd_w);
    free(env_block);

    ExitProcess(exit_code);
    return (int)exit_code;
}
