// io-guest: tiny zero-dependency static Linux guest agent for Io workspaces & rollout sandboxes.
// Drop-in wire-compatible replacement for src/inside/guest.ts (~1 MB static binary, ~1.5 MB RSS,
// zero Deno/glibc/socat/choom/setpriv/pgrep dependencies — works on Debian, Ubuntu, Fedora,
// Alpine musl, Arch, NixOS, BusyBox, x86_64, aarch64, macOS Virtualization.framework & WSL2).
//
// Usage:
//   io-guest --port <vsock_port> [--way name:/run/dir/sock:user]... [--service name:/run/dir/sock:user]...
//   io-guest --unix <listen_sock> [--way ...]... [--service ...]...
//
// Build:
//   cc -O2 -Wall -Wextra -static -pthread -o tools/io-guest tools/io-guest.c
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/vm_sockets.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/reboot.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_LINE     (256 * 1024)
#define PIECE_BYTES  (36 * 1024)
#define COMPUTER_CID 2
#define MAX_WAYS     16
#define MAX_SERVICES 16
#define MAX_WAITING  64
#define MAX_ANNOUNCE 64
#define TAKEN_MS     10000
#define AGENTS_FIRST 2000
#define AGENTS_LAST  2999
#define MAX_GROUPS   64
#define MAX_ARGV     512
#define MAX_ENV      512

typedef struct {
  char name[64];
  uid_t uid;
  gid_t gid;
  char home[256];
  char shell[256];
  gid_t groups[MAX_GROUPS];
  int ngroups;
} UserInfo;

typedef struct {
  char name[32];
  char path[256];
  char user[64];
} EndpointSpec;

typedef struct {
  char id[40];
  char way[32];
  int fd;
  int64_t expires_ms;
} WaitingConn;

static volatile sig_atomic_t g_setup = 0;
static EndpointSpec g_ways[MAX_WAYS];
static int g_nways = 0;
static EndpointSpec g_services[MAX_SERVICES];
static int g_nservices = 0;

static pthread_mutex_t g_ways_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_ways_fd = -1;
static WaitingConn g_waiting[MAX_WAITING * MAX_WAYS];
static int g_nwaiting = 0;

static int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int write_all(int fd, const void *buf, size_t len) {
  const uint8_t *p = (const uint8_t *)buf;
  while (len > 0) {
    ssize_t n = write(fd, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (n == 0) return -1;
    p += n;
    len -= (size_t)n;
  }
  return 0;
}

static void gen_uuid(char out[37]) {
  uint8_t b[16];
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  if (fd >= 0) {
    ssize_t r = read(fd, b, 16);
    (void)r;
    close(fd);
  } else {
    for (int i = 0; i < 16; i++) b[i] = (uint8_t)(rand() & 0xff);
  }
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  snprintf(out, 37,
           "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
           b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
           b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
}

// --- Base64 ---
static const char B64_ENC[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static size_t b64_encode(const uint8_t *in, size_t len, char *out) {
  size_t o = 0;
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = ((uint32_t)in[i]) << 16;
    if (i + 1 < len) v |= ((uint32_t)in[i + 1]) << 8;
    if (i + 2 < len) v |= (uint32_t)in[i + 2];
    out[o++] = B64_ENC[(v >> 18) & 63];
    out[o++] = B64_ENC[(v >> 12) & 63];
    out[o++] = (i + 1 < len) ? B64_ENC[(v >> 6) & 63] : '=';
    out[o++] = (i + 2 < len) ? B64_ENC[v & 63] : '=';
  }
  out[o] = '\0';
  return o;
}

static int b64_val(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static ssize_t b64_decode(const char *in, size_t len, uint8_t *out, size_t cap) {
  size_t o = 0;
  uint32_t acc = 0;
  int bits = 0;
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)in[i];
    if (c == '=' || isspace(c)) continue;
    int v = b64_val(c);
    if (v < 0) return -1;
    acc = (acc << 6) | (uint32_t)v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (o >= cap) return -1;
      out[o++] = (uint8_t)((acc >> bits) & 0xff);
    }
  }
  return (ssize_t)o;
}

// --- Minimal JSON helpers (handles strings, escapes, numbers, bools, flat arrays/objects) ---
typedef struct {
  char *buf;
  size_t len;
  size_t cap;
} StrBuf;

static void sb_init(StrBuf *sb, size_t cap) {
  sb->cap = cap < 64 ? 64 : cap;
  sb->buf = malloc(sb->cap);
  sb->len = 0;
  if (sb->buf) sb->buf[0] = '\0';
}

static void sb_append(StrBuf *sb, const char *s, size_t n) {
  if (!sb->buf) return;
  if (sb->len + n + 1 > sb->cap) {
    size_t nc = sb->cap * 2;
    while (nc < sb->len + n + 1) nc *= 2;
    char *nb = realloc(sb->buf, nc);
    if (!nb) return;
    sb->buf = nb;
    sb->cap = nc;
  }
  memcpy(sb->buf + sb->len, s, n);
  sb->len += n;
  sb->buf[sb->len] = '\0';
}

static void sb_puts(StrBuf *sb, const char *s) { sb_append(sb, s, strlen(s)); }

static void sb_json_str(StrBuf *sb, const char *s) {
  sb_append(sb, "\"", 1);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    char tmp[8];
    if (*p == '"') sb_puts(sb, "\\\"");
    else if (*p == '\\') sb_puts(sb, "\\\\");
    else if (*p == '\n') sb_puts(sb, "\\n");
    else if (*p == '\r') sb_puts(sb, "\\r");
    else if (*p == '\t') sb_puts(sb, "\\t");
    else if (*p < 0x20) {
      snprintf(tmp, sizeof(tmp), "\\u%04x", *p);
      sb_puts(sb, tmp);
    } else {
      sb_append(sb, (const char *)p, 1);
    }
  }
  sb_append(sb, "\"", 1);
}

static const char *skip_ws(const char *p) {
  while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
  return p;
}

static const char *parse_json_str(const char *p, char **out) {
  p = skip_ws(p);
  if (*p != '"') return NULL;
  p++;
  StrBuf sb;
  sb_init(&sb, 64);
  while (*p && *p != '"') {
    if (*p == '\\') {
      p++;
      if (!*p) { free(sb.buf); return NULL; }
      if (*p == '"' || *p == '\\' || *p == '/') sb_append(&sb, p, 1);
      else if (*p == 'b') sb_append(&sb, "\b", 1);
      else if (*p == 'f') sb_append(&sb, "\f", 1);
      else if (*p == 'n') sb_append(&sb, "\n", 1);
      else if (*p == 'r') sb_append(&sb, "\r", 1);
      else if (*p == 't') sb_append(&sb, "\t", 1);
      else if (*p == 'u') {
        // exactly four hex digits must follow (each looked at in turn: the string's end stops the look), and
        // \u0000 is refused, never taken as the string's end
        unsigned int cp = 0;
        for (int i = 1; i <= 4; i++) {
          int c = (unsigned char)p[i];
          if (!isxdigit(c)) { free(sb.buf); return NULL; }
          cp = cp * 16 + (unsigned int)(c <= '9' ? c - '0' : (c | 0x20) - 'a' + 10);
        }
        if (cp == 0) { free(sb.buf); return NULL; }
        {
          p += 4;
          char u8[4];
          size_t ul = 0;
          if (cp < 0x80) { u8[0] = (char)cp; ul = 1; }
          else if (cp < 0x800) {
            u8[0] = (char)(0xc0 | (cp >> 6));
            u8[1] = (char)(0x80 | (cp & 0x3f));
            ul = 2;
          } else {
            u8[0] = (char)(0xe0 | (cp >> 12));
            u8[1] = (char)(0x80 | ((cp >> 6) & 0x3f));
            u8[2] = (char)(0x80 | (cp & 0x3f));
            ul = 3;
          }
          sb_append(&sb, u8, ul);
        }
      }
      p++;
    } else {
      sb_append(&sb, p, 1);
      p++;
    }
  }
  if (*p != '"') { free(sb.buf); return NULL; }
  *out = sb.buf;
  return p + 1;
}

static const char *skip_json_val(const char *p) {
  p = skip_ws(p);
  if (*p == '"') {
    p++;
    while (*p && *p != '"') {
      if (*p == '\\' && p[1]) p += 2;
      else p++;
    }
    return *p == '"' ? p + 1 : NULL;
  }
  if (*p == '{' || *p == '[') {
    char open = *p, close = (open == '{') ? '}' : ']';
    int depth = 1;
    p++;
    while (*p && depth > 0) {
      if (*p == '"') {
        p = skip_json_val(p);
        if (!p) return NULL;
        continue;
      }
      if (*p == open) depth++;
      else if (*p == close) depth--;
      p++;
    }
    return depth == 0 ? p : NULL;
  }
  while (*p && *p != ',' && *p != '}' && *p != ']' && !isspace((unsigned char)*p)) p++;
  return p;
}

// Find top-level key in a JSON object; returns pointer to value start.
static const char *json_find_key(const char *obj, const char *want) {
  const char *p = skip_ws(obj);
  if (*p != '{') return NULL;
  p = skip_ws(p + 1);
  while (*p && *p != '}') {
    char *k = NULL;
    p = parse_json_str(p, &k);
    if (!p || !k) { free(k); return NULL; }
    p = skip_ws(p);
    if (*p != ':') { free(k); return NULL; }
    p = skip_ws(p + 1);
    if (strcmp(k, want) == 0) {
      free(k);
      return p;
    }
    free(k);
    p = skip_json_val(p);
    if (!p) return NULL;
    p = skip_ws(p);
    if (*p == ',') p = skip_ws(p + 1);
  }
  return NULL;
}

static char *json_get_str(const char *obj, const char *key) {
  const char *v = json_find_key(obj, key);
  if (!v) return NULL;
  char *out = NULL;
  if (!parse_json_str(v, &out)) return NULL;
  return out;
}

static bool json_get_bool(const char *obj, const char *key, bool dflt) {
  const char *v = json_find_key(obj, key);
  if (!v) return dflt;
  if (strncmp(v, "true", 4) == 0) return true;
  if (strncmp(v, "false", 5) == 0) return false;
  return dflt;
}

static bool json_get_double(const char *obj, const char *key, double *out) {
  const char *v = json_find_key(obj, key);
  if (!v) return false;
  char *end = NULL;
  double d = strtod(v, &end);
  if (end == v) return false;
  *out = d;
  return true;
}

static int json_get_str_array(const char *obj, const char *key, char **arr, int max_n) {
  const char *p = json_find_key(obj, key);
  if (!p) return -1;
  p = skip_ws(p);
  if (*p != '[') return -1;
  p = skip_ws(p + 1);
  int n = 0;
  while (*p && *p != ']') {
    if (n >= max_n) return -1;
    char *s = NULL;
    p = parse_json_str(p, &s);
    if (!p || !s) { free(s); return -1; }
    arr[n++] = s;
    p = skip_ws(p);
    if (*p == ',') p = skip_ws(p + 1);
  }
  return *p == ']' ? n : -1;
}

static int json_get_str_map(const char *obj, const char *key, char **keys, char **vals, int max_n) {
  const char *p = json_find_key(obj, key);
  if (!p) return 0;
  p = skip_ws(p);
  if (*p != '{') return -1;
  p = skip_ws(p + 1);
  int n = 0;
  while (*p && *p != '}') {
    if (n >= max_n) return -1;
    char *k = NULL, *v = NULL;
    p = parse_json_str(p, &k);
    if (!p || !k) { free(k); return -1; }
    p = skip_ws(p);
    if (*p != ':') { free(k); return -1; }
    p = parse_json_str(p + 1, &v);
    if (!p || !v) { free(k); free(v); return -1; }
    keys[n] = k;
    vals[n] = v;
    n++;
    p = skip_ws(p);
    if (*p == ',') p = skip_ws(p + 1);
  }
  return *p == '}' ? n : -1;
}

// --- Direct /etc/passwd and /etc/group lookup (zero NSS/glibc dependency!) ---
static bool valid_username(const char *s) {
  if (!s || !*s || strlen(s) > 32) return false;
  if (!(islower((unsigned char)s[0]) || s[0] == '_')) return false;
  for (const char *p = s + 1; *p; p++) {
    if (!(islower((unsigned char)*p) || isdigit((unsigned char)*p) || *p == '_' || *p == '-')) return false;
  }
  return true;
}

static bool lookup_user(const char *name, UserInfo *u) {
  if (!valid_username(name)) return false;
  FILE *f = fopen("/etc/passwd", "r");
  if (!f) return false;
  char line[1024];
  bool found = false;
  while (fgets(line, sizeof(line), f)) {
    char *nl = strchr(line, '\n');
    if (nl) *nl = '\0';
    char *f0 = line;
    char *c1 = strchr(f0, ':'); if (!c1) continue; *c1 = '\0';
    if (strcmp(f0, name) != 0) continue;
    char *f1 = c1 + 1;
    char *c2 = strchr(f1, ':'); if (!c2) continue; *c2 = '\0';
    char *f2 = c2 + 1;
    char *c3 = strchr(f2, ':'); if (!c3) continue; *c3 = '\0';
    char *f3 = c3 + 1;
    char *c4 = strchr(f3, ':'); if (!c4) continue; *c4 = '\0';
    char *f4 = c4 + 1;
    char *c5 = strchr(f4, ':'); if (!c5) continue; *c5 = '\0';
    char *f5 = c5 + 1;
    char *c6 = strchr(f5, ':'); if (!c6) continue; *c6 = '\0';
    char *f6 = c6 + 1;
    snprintf(u->name, sizeof(u->name), "%s", f0);
    u->uid = (uid_t)strtoul(f2, NULL, 10);
    u->gid = (gid_t)strtoul(f3, NULL, 10);
    snprintf(u->home, sizeof(u->home), "%s", f5[0] ? f5 : "/");
    snprintf(u->shell, sizeof(u->shell), "%s", f6[0] ? f6 : "/bin/sh");
    found = true;
    break;
  }
  fclose(f);
  if (!found) return false;

  u->ngroups = 0;
  u->groups[u->ngroups++] = u->gid;
  FILE *gf = fopen("/etc/group", "r");
  if (gf) {
    while (fgets(line, sizeof(line), gf) && u->ngroups < MAX_GROUPS) {
      char *nl = strchr(line, '\n');
      if (nl) *nl = '\0';
      char *g0 = line;
      char *c1 = strchr(g0, ':'); if (!c1) continue;
      char *c2 = strchr(c1 + 1, ':'); if (!c2) continue;
      char *c3 = strchr(c2 + 1, ':'); if (!c3) continue;
      *c3 = '\0';
      gid_t gid = (gid_t)strtoul(c2 + 1, NULL, 10);
      char *members = c3 + 1;
      char *save = NULL;
      for (char *tok = strtok_r(members, ",", &save); tok; tok = strtok_r(NULL, ",", &save)) {
        if (strcmp(tok, name) == 0) {
          bool dup = false;
          for (int i = 0; i < u->ngroups; i++) if (u->groups[i] == gid) dup = true;
          if (!dup && u->ngroups < MAX_GROUPS) u->groups[u->ngroups++] = gid;
          break;
        }
      }
    }
    fclose(gf);
  }
  return true;
}

static int count_user_procs(uid_t uid) {
  DIR *d = opendir("/proc");
  if (!d) return 0;
  int count = 0;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    if (!isdigit((unsigned char)e->d_name[0])) continue;
    char p[64];
    snprintf(p, sizeof(p), "/proc/%s/status", e->d_name);
    FILE *f = fopen(p, "r");
    if (!f) continue;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
      if (strncmp(line, "Uid:", 4) == 0) {
        unsigned long ruid = 0;
        if (sscanf(line + 4, "%lu", &ruid) == 1 && (uid_t)ruid == uid) count++;
        break;
      }
    }
    fclose(f);
  }
  closedir(d);
  return count;
}

static void send_json_line(int fd, const char *json) {
  size_t n = strlen(json);
  write_all(fd, json, n);
  write_all(fd, "\n", 1);
}

static void send_error(int fd, const char *msg) {
  StrBuf sb;
  sb_init(&sb, 128);
  sb_puts(&sb, "{\"error\":");
  sb_json_str(&sb, msg);
  sb_puts(&sb, "}\n");
  write_all(fd, sb.buf, sb.len);
  free(sb.buf);
}

static void splice_bidi(int a, int b, const uint8_t *init_to_b, size_t init_len) {
  if (init_len > 0 && write_all(b, init_to_b, init_len) < 0) return;
  uint8_t buf[32768];
  bool a_open = true, b_open = true;
  while (a_open || b_open) {
    struct pollfd pfds[2];
    pfds[0].fd = a_open ? a : -1;
    pfds[0].events = POLLIN;
    pfds[1].fd = b_open ? b : -1;
    pfds[1].events = POLLIN;
    int r = poll(pfds, 2, 60000);
    if (r < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (r == 0) continue;
    if (a_open && (pfds[0].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t n = read(a, buf, sizeof(buf));
      if (n <= 0) {
        a_open = false;
        shutdown(b, SHUT_WR);
      } else if (write_all(b, buf, (size_t)n) < 0) {
        break;
      }
    }
    if (b_open && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t n = read(b, buf, sizeof(buf));
      if (n <= 0) {
        b_open = false;
        shutdown(a, SHUT_WR);
      } else if (write_all(a, buf, (size_t)n) < 0) {
        break;
      }
    }
  }
}

// --- Buffered line reader on socket ---
typedef struct {
  int fd;
  uint8_t *buf;
  size_t len;
  size_t cap;
} LineReader;

static void lr_init(LineReader *lr, int fd) {
  lr->fd = fd;
  lr->cap = 65536;
  lr->buf = malloc(lr->cap);
  lr->len = 0;
}

static void lr_free(LineReader *lr) {
  free(lr->buf);
  lr->buf = NULL;
  lr->len = 0;
}

static char *lr_read_line(LineReader *lr) {
  for (;;) {
    uint8_t *nl = memchr(lr->buf, '\n', lr->len);
    if (nl) {
      size_t llen = (size_t)(nl - lr->buf);
      char *out = malloc(llen + 1);
      if (!out) return NULL;
      memcpy(out, lr->buf, llen);
      out[llen] = '\0';
      size_t rem = lr->len - (llen + 1);
      memmove(lr->buf, nl + 1, rem);
      lr->len = rem;
      return out;
    }
    if (lr->len >= MAX_LINE) return NULL;
    if (lr->len + 16384 > lr->cap) {
      size_t nc = lr->cap * 2;
      if (nc > MAX_LINE + 16384) nc = MAX_LINE + 16384;
      uint8_t *nb = realloc(lr->buf, nc);
      if (!nb) return NULL;
      lr->buf = nb;
      lr->cap = nc;
    }
    ssize_t n = read(lr->fd, lr->buf + lr->len, lr->cap - lr->len);
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      return NULL;
    }
    lr->len += (size_t)n;
  }
}

static int parse_signal_name(const char *s) {
  if (!s) return 0;
  if (strcmp(s, "SIGTERM") == 0) return SIGTERM;
  if (strcmp(s, "SIGKILL") == 0) return SIGKILL;
  if (strcmp(s, "SIGINT") == 0) return SIGINT;
  if (strcmp(s, "SIGHUP") == 0) return SIGHUP;
  return 0;
}

static const char *signal_name(int sig) {
  switch (sig) {
    case SIGTERM: return "SIGTERM";
    case SIGKILL: return "SIGKILL";
    case SIGINT:  return "SIGINT";
    case SIGHUP:  return "SIGHUP";
    case SIGSEGV: return "SIGSEGV";
    case SIGABRT: return "SIGABRT";
    case SIGPIPE: return "SIGPIPE";
    case SIGALRM: return "SIGALRM";
    default:      return "SIGKILL";
  }
}

// Resolve executable in PATH if argv0 has no '/'
static void resolve_exec(const char *argv0, const char *path_env, char *out, size_t cap) {
  if (strchr(argv0, '/')) {
    snprintf(out, cap, "%s", argv0);
    return;
  }
  char tmp[1024];
  snprintf(tmp, sizeof(tmp), "%s", path_env ? path_env : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
  char *save = NULL;
  for (char *dir = strtok_r(tmp, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
    snprintf(out, cap, "%s/%s", dir, argv0);
    if (access(out, X_OK) == 0) return;
  }
  snprintf(out, cap, "%s", argv0);
}

static void handle_run(int conn, const char *req, LineReader *lr) {
  char *uname = json_get_str(req, "user");
  if (!uname) { send_error(conn, "no such user"); return; }
  UserInfo u;
  if (!lookup_user(uname, &u)) {
    free(uname);
    send_error(conn, "no such user");
    return;
  }
  free(uname);

  if (!g_setup && u.uid != 0) {
    send_error(conn, "this start of the machine is not set up: no program of a user is started in it yet");
    return;
  }
  bool agent = json_get_bool(req, "agent", false);
  if (agent && !(u.uid >= AGENTS_FIRST && u.uid <= AGENTS_LAST)) {
    send_error(conn, "not an agent's user");
    return;
  }

  char *argv[MAX_ARGV];
  int argc = json_get_str_array(req, "argv", argv, MAX_ARGV - 1);
  if (argc <= 0) {
    send_error(conn, "argv is a list of words");
    return;
  }
  argv[argc] = NULL;

  char *ekeys[MAX_ENV], *evals[MAX_ENV];
  int nenv = json_get_str_map(req, "env", ekeys, evals, MAX_ENV - 16);
  if (nenv < 0) {
    for (int i = 0; i < argc; i++) free(argv[i]);
    send_error(conn, "env is names and their words");
    return;
  }

  char *cwd_in = json_get_str(req, "cwd");
  const char *cwd = (cwd_in && cwd_in[0]) ? cwd_in : u.home;

  // Build final envp: default base env + overrides from request
  const char *def_k[] = {"HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH"};
  const char *def_v[] = {u.home, u.name, u.name, u.shell, "C.UTF-8", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"};
  char *envp[MAX_ENV + 16];
  int ep = 0;
  const char *path_val = def_v[5];

  for (int i = 0; i < 6; i++) {
    bool overridden = false;
    for (int j = 0; j < nenv; j++) {
      if (strcmp(ekeys[j], def_k[i]) == 0) { overridden = true; break; }
    }
    if (!overridden) {
      size_t sz = strlen(def_k[i]) + 1 + strlen(def_v[i]) + 1;
      char *entry = malloc(sz);
      snprintf(entry, sz, "%s=%s", def_k[i], def_v[i]);
      envp[ep++] = entry;
    }
  }
  if (agent) {
    bool has_dd = false;
    for (int j = 0; j < nenv; j++) if (strcmp(ekeys[j], "DENO_DIR") == 0) has_dd = true;
    if (!has_dd) {
      const char *dd = getenv("DENO_DIR");
      if (!dd || !*dd) dd = "/var/cache/io-deno";
      size_t sz = 10 + strlen(dd);
      char *entry = malloc(sz);
      snprintf(entry, sz, "DENO_DIR=%s", dd);
      envp[ep++] = entry;
    }
  }
  for (int j = 0; j < nenv; j++) {
    if (strcmp(ekeys[j], "PATH") == 0) path_val = evals[j];
    size_t sz = strlen(ekeys[j]) + 1 + strlen(evals[j]) + 1;
    char *entry = malloc(sz);
    snprintf(entry, sz, "%s=%s", ekeys[j], evals[j]);
    envp[ep++] = entry;
  }
  envp[ep] = NULL;

  char exec_path[1024];
  resolve_exec(argv[0], path_val, exec_path, sizeof(exec_path));

  int pin[2], pout[2], perr[2];
  if (pipe2(pin, O_CLOEXEC) < 0 || pipe2(pout, O_CLOEXEC) < 0 || pipe2(perr, O_CLOEXEC) < 0) {
    send_error(conn, "pipe failed");
    goto cleanup;
  }

  pid_t pid = fork();
  if (pid < 0) {
    close(pin[0]); close(pin[1]); close(pout[0]); close(pout[1]); close(perr[0]); close(perr[1]);
    send_error(conn, "fork failed");
    goto cleanup;
  }
  if (pid == 0) {
    // Child: new session/pgrp, normal OOM score, drop privileges, chdir, execve
    setsid();
    int ofd = open("/proc/self/oom_score_adj", O_WRONLY);
    if (ofd >= 0) { ssize_t r = write(ofd, "0\n", 2); (void)r; close(ofd); }
    dup2(pin[0], 0);
    dup2(pout[1], 1);
    dup2(perr[1], 2);
    close(pin[0]); close(pin[1]);
    close(pout[0]); close(pout[1]);
    close(perr[0]); close(perr[1]);
    // Reset signals to default
    signal(SIGPIPE, SIG_DFL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);

    if (u.uid != getuid() || u.gid != getgid()) {
      if (setgroups((size_t)u.ngroups, u.groups) != 0) _exit(126);
      if (setgid(u.gid) != 0) _exit(126);
      if (setuid(u.uid) != 0) _exit(126);
    } else if (getuid() == 0 && u.uid != 0) {
      if (setgroups((size_t)u.ngroups, u.groups) != 0) _exit(126);
      if (setgid(u.gid) != 0) _exit(126);
      if (setuid(u.uid) != 0) _exit(126);
    }
    if (chdir(cwd) != 0) {
      if (agent) {
        char msg[512];
        int mn = snprintf(msg, sizeof(msg), "io: %s may not enter %s\n", u.name, cwd);
        ssize_t r = write(2, msg, (size_t)mn);
        (void)r;
        _exit(126);
      }
      if (chdir("/") != 0) _exit(126);
    }
    execve(exec_path, argv, envp);
    // Fallback: try raw argv[0] in case exec_path failed
    execve(argv[0], argv, envp);
    char emsg[256];
    int en = snprintf(emsg, sizeof(emsg), "io-guest: exec %s: %s\n", argv[0], strerror(errno));
    ssize_t r = write(2, emsg, (size_t)en);
    (void)r;
    _exit(127);
  }

  // Parent
  close(pin[0]);
  close(pout[1]);
  close(perr[1]);

  char started_msg[64];
  snprintf(started_msg, sizeof(started_msg), "{\"started\":%d}", (int)pid);
  send_json_line(conn, started_msg);

  // Set stdout/stderr pipes non-blocking? Blocking read after poll is fine and simple
  bool out_open = true, err_open = true, conn_open = true, stdin_open = true;
  uint8_t rbuf[PIECE_BYTES];
  char b64buf[PIECE_BYTES * 2 + 32];
  int64_t kill_deadline = 0;

  // First process any already-buffered lines in lr (e.g. client pipelined input+eof)
  while (conn_open) {
    uint8_t *nl = memchr(lr->buf, '\n', lr->len);
    if (!nl) break;
    size_t llen = (size_t)(nl - lr->buf);
    char *line = malloc(llen + 1);
    memcpy(line, lr->buf, llen);
    line[llen] = '\0';
    size_t rem = lr->len - (llen + 1);
    memmove(lr->buf, nl + 1, rem);
    lr->len = rem;
    char *inp = json_get_str(line, "i");
    if (inp) {
      if (stdin_open) {
        uint8_t *dec = malloc(strlen(inp) + 4);
        ssize_t dn = b64_decode(inp, strlen(inp), dec, strlen(inp) + 4);
        if (dn > 0) write_all(pin[1], dec, (size_t)dn);
        free(dec);
      }
      free(inp);
    } else if (json_get_bool(line, "eof", false)) {
      if (stdin_open) { close(pin[1]); stdin_open = false; }
    } else {
      char *ks = json_get_str(line, "kill");
      if (ks) {
        int s = parse_signal_name(ks);
        if (s) kill(-pid, s);
        free(ks);
      }
    }
    free(line);
  }

  while (out_open || err_open) {
    struct pollfd pfds[3];
    pfds[0].fd = out_open ? pout[0] : -1;
    pfds[0].events = POLLIN;
    pfds[1].fd = err_open ? perr[0] : -1;
    pfds[1].events = POLLIN;
    pfds[2].fd = conn_open ? conn : -1;
    pfds[2].events = POLLIN;

    int timeout = kill_deadline ? 200 : 1000;
    int pr = poll(pfds, 3, timeout);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (kill_deadline && now_ms() >= kill_deadline) {
      kill(-pid, SIGKILL);
      kill_deadline = 0;
    }
    if (out_open && (pfds[0].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t n = read(pout[0], rbuf, sizeof(rbuf));
      if (n <= 0) { close(pout[0]); out_open = false; }
      else if (conn_open) {
        b64_encode(rbuf, (size_t)n, b64buf);
        StrBuf sb;
        sb_init(&sb, strlen(b64buf) + 16);
        sb_puts(&sb, "{\"o\":\"");
        sb_puts(&sb, b64buf);
        sb_puts(&sb, "\"}\n");
        if (write_all(conn, sb.buf, sb.len) < 0) conn_open = false;
        free(sb.buf);
      }
    }
    if (err_open && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t n = read(perr[0], rbuf, sizeof(rbuf));
      if (n <= 0) { close(perr[0]); err_open = false; }
      else if (conn_open) {
        b64_encode(rbuf, (size_t)n, b64buf);
        StrBuf sb;
        sb_init(&sb, strlen(b64buf) + 16);
        sb_puts(&sb, "{\"e\":\"");
        sb_puts(&sb, b64buf);
        sb_puts(&sb, "\"}\n");
        if (write_all(conn, sb.buf, sb.len) < 0) conn_open = false;
        free(sb.buf);
      }
    }
    if (conn_open && (pfds[2].revents & (POLLIN | POLLHUP | POLLERR))) {
      if (lr->len + 16384 > lr->cap) {
        size_t nc = lr->cap * 2;
        if (nc > MAX_LINE + 16384) nc = MAX_LINE + 16384;
        uint8_t *nb = realloc(lr->buf, nc);
        if (nb) { lr->buf = nb; lr->cap = nc; }
      }
      ssize_t n = read(conn, lr->buf + lr->len, lr->cap - lr->len);
      if (n <= 0) {
        conn_open = false;
        if (stdin_open) { close(pin[1]); stdin_open = false; }
        kill(-pid, SIGTERM);
        kill_deadline = now_ms() + 5000;
      } else {
        lr->len += (size_t)n;
        uint8_t *nl;
        while ((nl = memchr(lr->buf, '\n', lr->len)) != NULL) {
          size_t llen = (size_t)(nl - lr->buf);
          char *line = malloc(llen + 1);
          memcpy(line, lr->buf, llen);
          line[llen] = '\0';
          size_t rem = lr->len - (llen + 1);
          memmove(lr->buf, nl + 1, rem);
          lr->len = rem;

          char *inp = json_get_str(line, "i");
          if (inp) {
            if (stdin_open) {
              uint8_t *dec = malloc(strlen(inp) + 4);
              ssize_t dn = b64_decode(inp, strlen(inp), dec, strlen(inp) + 4);
              if (dn > 0) write_all(pin[1], dec, (size_t)dn);
              free(dec);
            }
            free(inp);
          } else if (json_get_bool(line, "eof", false)) {
            if (stdin_open) { close(pin[1]); stdin_open = false; }
          } else {
            char *ks = json_get_str(line, "kill");
            if (ks) {
              int s = parse_signal_name(ks);
              if (s) kill(-pid, s);
              free(ks);
            }
          }
          free(line);
        }
      }
    }
  }

  if (stdin_open) close(pin[1]);
  if (out_open) close(pout[0]);
  if (err_open) close(perr[0]);

  int wstatus = 0;
  while (waitpid(pid, &wstatus, 0) < 0 && errno == EINTR) {}
  kill(-pid, SIGKILL);

  if (conn_open) {
    char end_msg[128];
    if (WIFSIGNALED(wstatus)) {
      snprintf(end_msg, sizeof(end_msg), "{\"exit\":null,\"signal\":\"%s\"}", signal_name(WTERMSIG(wstatus)));
    } else {
      snprintf(end_msg, sizeof(end_msg), "{\"exit\":%d}", WIFEXITED(wstatus) ? WEXITSTATUS(wstatus) : 1);
    }
    send_json_line(conn, end_msg);
  }

cleanup:
  for (int i = 0; i < argc; i++) free(argv[i]);
  for (int i = 0; i < nenv; i++) { free(ekeys[i]); free(evals[i]); }
  for (int i = 0; i < ep; i++) free(envp[i]);
  free(cwd_in);
}

static void handle_end(int conn, const char *req) {
  char *uname = json_get_str(req, "user");
  UserInfo u;
  if (!uname || !lookup_user(uname, &u)) {
    free(uname);
    send_error(conn, "no such user");
    return;
  }
  free(uname);
  if (u.uid == 0) {
    send_error(conn, "not root's programs");
    return;
  }
  int had = count_user_procs(u.uid);
  for (int i = 0; i < 50 && count_user_procs(u.uid) > 0; i++) {
    pid_t p = fork();
    if (p == 0) {
      int ofd = open("/proc/self/oom_score_adj", O_WRONLY);
      if (ofd >= 0) { ssize_t r = write(ofd, "0\n", 2); (void)r; close(ofd); }
      gid_t empty = u.gid;
      if (setgroups(0, &empty) != 0) _exit(1);
      if (setgid(u.gid) != 0) _exit(1);
      if (setuid(u.uid) != 0) _exit(1);
      kill(-1, SIGKILL);
      _exit(0);
    } else if (p > 0) {
      int st = 0;
      waitpid(p, &st, 0);
    }
    usleep(50000);
  }
  char resp[64];
  snprintf(resp, sizeof(resp), "{\"ended\":%d}", had);
  send_json_line(conn, resp);
}

static void handle_dial(int conn, const char *req, const uint8_t *rest, size_t rest_len) {
  if (!g_setup) {
    send_error(conn, "this start of the machine is not set up: no program of a user is started in it yet");
    return;
  }
  char *svc = json_get_str(req, "service");
  if (!svc) { send_error(conn, "not understood"); return; }
  EndpointSpec *found = NULL;
  for (int i = 0; i < g_nservices; i++) {
    if (strcmp(g_services[i].name, svc) == 0) { found = &g_services[i]; break; }
  }
  free(svc);
  if (!found) { send_error(conn, "not understood"); return; }
  UserInfo u;
  if (!lookup_user(found->user, &u)) { send_error(conn, "no such user"); return; }

  // Fork as service user so kernel checks socket DAC permissions as that exact user!
  pid_t p = fork();
  if (p == 0) {
    int ofd = open("/proc/self/oom_score_adj", O_WRONLY);
    if (ofd >= 0) { ssize_t r = write(ofd, "0\n", 2); (void)r; close(ofd); }
    gid_t empty = u.gid;
    if (u.uid != getuid() || u.gid != getgid()) {
      if (setgroups(0, &empty) != 0) _exit(1);
      if (setgid(u.gid) != 0) _exit(1);
      if (setuid(u.uid) != 0) _exit(1);
    }
    int sfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (sfd < 0) _exit(1);
    struct sockaddr_un sa;
    memset(&sa, 0, sizeof(sa));
    sa.sun_family = AF_UNIX;
    snprintf(sa.sun_path, sizeof(sa.sun_path), "%s", found->path);
    if (connect(sfd, (struct sockaddr *)&sa, sizeof(sa)) < 0) _exit(1);
    splice_bidi(conn, sfd, rest, rest_len);
    close(sfd);
    _exit(0);
  } else if (p > 0) {
    int st = 0;
    waitpid(p, &st, 0);
  }
}

static void reap_expired_locked(int64_t t) {
  int w = 0;
  for (int i = 0; i < g_nwaiting; i++) {
    if (g_waiting[i].expires_ms <= t) {
      close(g_waiting[i].fd);
    } else {
      g_waiting[w++] = g_waiting[i];
    }
  }
  g_nwaiting = w;
}

static void *way_listener_thread(void *arg) {
  EndpointSpec *sp = (EndpointSpec *)arg;
  UserInfo u;
  if (!lookup_user(sp->user, &u)) {
    fprintf(stderr, "io-guest: way %s: unknown user %s\n", sp->name, sp->user);
    return NULL;
  }
  char dir[256];
  snprintf(dir, sizeof(dir), "%s", sp->path);
  char *slash = strrchr(dir, '/');
  if (!slash || slash == dir) return NULL;
  *slash = '\0';

  unlink(sp->path);
  mkdir(dir, 0700);
  if (chown(dir, 0, u.gid) != 0) { /* ignore if non-root test */ }
  chmod(dir, 0710);

  int lfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (lfd < 0) return NULL;
  struct sockaddr_un sa;
  memset(&sa, 0, sizeof(sa));
  sa.sun_family = AF_UNIX;
  snprintf(sa.sun_path, sizeof(sa.sun_path), "%s", sp->path);
  if (bind(lfd, (struct sockaddr *)&sa, sizeof(sa)) < 0 || listen(lfd, 64) < 0) {
    fprintf(stderr, "io-guest: way %s bind(%s): %s\n", sp->name, sp->path, strerror(errno));
    close(lfd);
    return NULL;
  }
  if (chown(sp->path, u.uid, u.gid) != 0) { /* ignore if non-root test */ }
  chmod(sp->path, 0600);

  time_t sec = 0;
  int said = 0;
  for (;;) {
    int cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
    if (cfd < 0) {
      if (errno == EINTR) continue;
      break;
    }
    time_t now_s = time(NULL);
    if (now_s != sec) { sec = now_s; said = 0; }

    pthread_mutex_lock(&g_ways_mu);
    int64_t t = now_ms();
    reap_expired_locked(t);
    int mine = 0;
    for (int i = 0; i < g_nwaiting; i++) {
      if (strcmp(g_waiting[i].way, sp->name) == 0) mine++;
    }
    if (g_ways_fd < 0 || mine >= MAX_WAITING || ++said > MAX_ANNOUNCE || g_nwaiting >= MAX_WAITING * MAX_WAYS) {
      pthread_mutex_unlock(&g_ways_mu);
      close(cfd);
      continue;
    }
    WaitingConn *wc = &g_waiting[g_nwaiting++];
    gen_uuid(wc->id);
    snprintf(wc->way, sizeof(wc->way), "%s", sp->name);
    wc->fd = cfd;
    wc->expires_ms = t + TAKEN_MS;
    char msg[128];
    snprintf(msg, sizeof(msg), "{\"way\":\"%s\",\"id\":\"%s\"}\n", wc->way, wc->id);
    if (write_all(g_ways_fd, msg, strlen(msg)) < 0) {
      // ways connection died
      g_ways_fd = -1;
    }
    pthread_mutex_unlock(&g_ways_mu);
  }
  close(lfd);
  return NULL;
}

static void *conn_thread(void *arg) {
  int conn = (int)(intptr_t)arg;
  LineReader lr;
  lr_init(&lr, conn);
  char *line = lr_read_line(&lr);
  if (!line) goto done;

  char *op = json_get_str(line, "op");
  if (!op) {
    send_error(conn, "not understood");
  } else if (strcmp(op, "ping") == 0) {
    send_json_line(conn, "{\"ok\":true}");
  } else if (strcmp(op, "clock") == 0) {
    double ms = 0;
    if (json_get_double(line, "ms", &ms) && ms > 1.6e12 && ms < 4e12) {
      struct timespec ts;
      ts.tv_sec = (time_t)(ms / 1000.0);
      ts.tv_nsec = (long)((ms - (double)ts.tv_sec * 1000.0) * 1e6);
      if (clock_settime(CLOCK_REALTIME, &ts) == 0) send_json_line(conn, "{\"ok\":true}");
      else send_error(conn, "the clock could not be set");
    } else {
      send_error(conn, "the clock could not be set");
    }
  } else if (strcmp(op, "up") == 0) {
    g_setup = 1;
    send_json_line(conn, "{\"ok\":true}");
  } else if (strcmp(op, "off") == 0) {
    send_json_line(conn, "{\"ok\":true}");
    sync();
    pid_t p = fork();
    if (p == 0) {
      execl("/usr/bin/systemctl", "systemctl", "poweroff", (char *)NULL);
      execl("/sbin/poweroff", "poweroff", (char *)NULL);
      execl("/usr/sbin/poweroff", "poweroff", (char *)NULL);
      reboot(RB_POWER_OFF);
      _exit(0);
    }
  } else if (strcmp(op, "run") == 0) {
    handle_run(conn, line, &lr);
  } else if (strcmp(op, "end") == 0) {
    handle_end(conn, line);
  } else if (strcmp(op, "ways") == 0) {
    pthread_mutex_lock(&g_ways_mu);
    g_ways_fd = conn;
    pthread_mutex_unlock(&g_ways_mu);
    uint8_t sink[256];
    while (read(conn, sink, sizeof(sink)) > 0) {}
    pthread_mutex_lock(&g_ways_mu);
    if (g_ways_fd == conn) g_ways_fd = -1;
    pthread_mutex_unlock(&g_ways_mu);
  } else if (strcmp(op, "attach") == 0) {
    char *id = json_get_str(line, "id");
    int target_fd = -1;
    if (id) {
      pthread_mutex_lock(&g_ways_mu);
      for (int i = 0; i < g_nwaiting; i++) {
        if (strcmp(g_waiting[i].id, id) == 0) {
          target_fd = g_waiting[i].fd;
          g_waiting[i] = g_waiting[--g_nwaiting];
          break;
        }
      }
      pthread_mutex_unlock(&g_ways_mu);
      free(id);
    }
    if (target_fd >= 0) {
      splice_bidi(conn, target_fd, lr.buf, lr.len);
      close(target_fd);
    }
  } else if (strcmp(op, "dial") == 0) {
    handle_dial(conn, line, lr.buf, lr.len);
  } else {
    send_error(conn, "not understood");
  }
  free(op);
  free(line);

done:
  lr_free(&lr);
  close(conn);
  return NULL;
}

static bool parse_spec(const char *s, EndpointSpec *out) {
  const char *c1 = strchr(s, ':');
  if (!c1) return false;
  const char *c2 = strchr(c1 + 1, ':');
  if (!c2) return false;
  size_t nlen = (size_t)(c1 - s);
  size_t plen = (size_t)(c2 - (c1 + 1));
  if (nlen == 0 || nlen >= sizeof(out->name) || plen == 0 || plen >= sizeof(out->path) || !c2[1]) return false;
  memcpy(out->name, s, nlen); out->name[nlen] = '\0';
  memcpy(out->path, c1 + 1, plen); out->path[plen] = '\0';
  snprintf(out->user, sizeof(out->user), "%s", c2 + 1);
  return true;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  int vsock_port = 0;
  const char *unix_path = NULL;
  bool allow_any_cid = false;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
      vsock_port = atoi(argv[++i]);
    } else if (strcmp(argv[i], "--unix") == 0 && i + 1 < argc) {
      unix_path = argv[++i];
    } else if (strcmp(argv[i], "--way") == 0 && i + 1 < argc) {
      if (g_nways < MAX_WAYS && parse_spec(argv[++i], &g_ways[g_nways])) g_nways++;
    } else if (strcmp(argv[i], "--service") == 0 && i + 1 < argc) {
      if (g_nservices < MAX_SERVICES && parse_spec(argv[++i], &g_services[g_nservices])) g_nservices++;
    } else if (strcmp(argv[i], "--allow-any-cid") == 0) {
      allow_any_cid = true;
    }
  }

  if (!unix_path && (vsock_port < 1 || vsock_port > 1023)) {
    fprintf(stderr, "usage: io-guest (--port 1..1023 | --unix /path/to.sock) [--way name:path:user] [--service name:path:user]\n");
    return 2;
  }

  for (int i = 0; i < g_nways; i++) {
    pthread_t th;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&th, &attr, way_listener_thread, &g_ways[i]);
    pthread_attr_destroy(&attr);
  }

  int lfd = -1;
  if (unix_path) {
    unlink(unix_path);
    lfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (lfd < 0) { perror("socket unix"); return 1; }
    struct sockaddr_un sa;
    memset(&sa, 0, sizeof(sa));
    sa.sun_family = AF_UNIX;
    snprintf(sa.sun_path, sizeof(sa.sun_path), "%s", unix_path);
    if (bind(lfd, (struct sockaddr *)&sa, sizeof(sa)) < 0 || listen(lfd, 128) < 0) {
      perror("bind/listen unix");
      return 1;
    }
    chmod(unix_path, 0600);
    printf("io-guest: listening on unix %s\n", unix_path);
    fflush(stdout);
  } else {
    lfd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (lfd < 0) { perror("socket vsock"); return 1; }
    struct sockaddr_vm svm;
    memset(&svm, 0, sizeof(svm));
    svm.svm_family = AF_VSOCK;
    svm.svm_cid = VMADDR_CID_ANY;
    svm.svm_port = (unsigned int)vsock_port;
    if (bind(lfd, (struct sockaddr *)&svm, sizeof(svm)) < 0 || listen(lfd, 128) < 0) {
      perror("bind/listen vsock");
      return 1;
    }
    printf("io-guest: listening on vsock port %d\n", vsock_port);
    fflush(stdout);
  }

  for (;;) {
    int cfd;
    if (unix_path) {
      cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
    } else {
      struct sockaddr_vm peer;
      socklen_t plen = sizeof(peer);
      cfd = accept4(lfd, (struct sockaddr *)&peer, &plen, SOCK_CLOEXEC);
      if (cfd >= 0 && !allow_any_cid && peer.svm_cid != COMPUTER_CID) {
        close(cfd);
        continue;
      }
    }
    if (cfd < 0) {
      if (errno == EINTR) continue;
      break;
    }
    pthread_t th;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&th, &attr, conn_thread, (void *)(intptr_t)cfd) != 0) {
      close(cfd);
    }
    pthread_attr_destroy(&attr);
  }
  close(lfd);
  return 0;
}
