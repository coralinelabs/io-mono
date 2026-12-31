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
#include <limits.h>
#include <linux/vm_sockets.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/reboot.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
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
#define POOL_FIRST   3000
#define POOL_LAST    3031
#define MAX_GROUPS   64
#define MAX_ARGV     512
#define MAX_ENV      512
#define STDIN_BUF_MAX (256 * 1024)
#define SUN_PATH_MAX (sizeof(((struct sockaddr_un *)0)->sun_path))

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
  char path[108];
  char user[64];
  char group[64];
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

static void close_fds_from(int first, int keep1, int keep2) {
  if (keep1 < first && keep2 < first) {
#ifdef __NR_close_range
    if (syscall(__NR_close_range, (unsigned int)first, ~0U, 0U) == 0) return;
#endif
  }
  long lim = sysconf(_SC_OPEN_MAX);
  if (lim < 0 || lim > 65536) lim = 4096;
  for (int fd = first; fd < (int)lim; fd++) {
    if (fd != keep1 && fd != keep2) close(fd);
  }
}

static bool gen_uuid(char out[37]) {
  uint8_t b[16];
  memset(b, 0, sizeof(b));
  size_t off = 0;
  while (off < sizeof(b)) {
    ssize_t r = getrandom(b + off, sizeof(b) - off, 0);
    if (r < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (r == 0) break;
    off += (size_t)r;
  }
  if (off < sizeof(b)) {
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    while (off < sizeof(b)) {
      ssize_t r = read(fd, b + off, sizeof(b) - off);
      if (r < 0) {
        if (errno == EINTR) continue;
        close(fd);
        return false;
      }
      if (r == 0) { close(fd); return false; }
      off += (size_t)r;
    }
    close(fd);
  }
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  snprintf(out, 37,
           "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
           b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
           b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
  return true;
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
    if (n >= max_n) {
      for (int i = 0; i < n; i++) free(arr[i]);
      return -1;
    }
    char *s = NULL;
    p = parse_json_str(p, &s);
    if (!p || !s) {
      free(s);
      for (int i = 0; i < n; i++) free(arr[i]);
      return -1;
    }
    arr[n++] = s;
    p = skip_ws(p);
    if (*p == ',') p = skip_ws(p + 1);
  }
  if (*p != ']') {
    for (int i = 0; i < n; i++) free(arr[i]);
    return -1;
  }
  return n;
}

static int json_get_str_map(const char *obj, const char *key, char **keys, char **vals, int max_n) {
  const char *p = json_find_key(obj, key);
  if (!p) return 0;
  p = skip_ws(p);
  if (*p != '{') return -1;
  p = skip_ws(p + 1);
  int n = 0;
  while (*p && *p != '}') {
    if (n >= max_n) {
      for (int i = 0; i < n; i++) { free(keys[i]); free(vals[i]); }
      return -1;
    }
    char *k = NULL, *v = NULL;
    p = parse_json_str(p, &k);
    if (!p || !k) {
      free(k);
      for (int i = 0; i < n; i++) { free(keys[i]); free(vals[i]); }
      return -1;
    }
    p = skip_ws(p);
    if (*p != ':') {
      free(k);
      for (int i = 0; i < n; i++) { free(keys[i]); free(vals[i]); }
      return -1;
    }
    p = parse_json_str(p + 1, &v);
    if (!p || !v) {
      free(k); free(v);
      for (int i = 0; i < n; i++) { free(keys[i]); free(vals[i]); }
      return -1;
    }
    keys[n] = k;
    vals[n] = v;
    n++;
    p = skip_ws(p);
    if (*p == ',') p = skip_ws(p + 1);
  }
  if (*p != '}') {
    for (int i = 0; i < n; i++) { free(keys[i]); free(vals[i]); }
    return -1;
  }
  return n;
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

static bool lookup_group(const char *name, gid_t *out) {
  if (!valid_username(name)) return false;
  FILE *gf = fopen("/etc/group", "re");
  if (!gf) return false;
  char line[1024];
  bool found = false;
  while (fgets(line, sizeof(line), gf)) {
    char *c1 = strchr(line, ':'); if (!c1) continue;
    *c1 = '\0';
    if (strcmp(line, name) != 0) continue;
    char *c2 = strchr(c1 + 1, ':'); if (!c2) continue;
    *out = (gid_t)strtoul(c2 + 1, NULL, 10);
    found = true;
    break;
  }
  fclose(gf);
  return found;
}

static bool lookup_user(const char *name, UserInfo *u) {
  if (!valid_username(name)) return false;
  FILE *f = fopen("/etc/passwd", "re");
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
  FILE *gf = fopen("/etc/group", "re");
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
  if (!d) return -1;
  int count = 0;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    if (!isdigit((unsigned char)e->d_name[0])) continue;
    char p[300];
    snprintf(p, sizeof(p), "/proc/%s/status", e->d_name);
    FILE *f = fopen(p, "re");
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

// What one removal has done. Below the folder it empties it goes RM_DEPTH folders deep in one go and no deeper (a
// descriptor is held for every folder on the way down). What lies deeper is not left where it is: it is moved up
// into the folder that is being emptied (`top_fd`), under a random name of its own, and goes in the next pass.
#define RM_DEPTH 32
// ...and a folder is gone over so many times and no more: what is still in it after that has stayed.
#define RM_PASSES 4096
typedef struct {
  int top_fd;          // the folder that is being emptied (-1: none, and nothing is moved)
  bool shared_root;    // world-writable root (/tmp, /var/tmp, /dev/shm): require atomic RENAME_NOREPLACE
  unsigned long done;  // what was taken away, or moved up
  unsigned long moved; // ...and of that, what was moved up
  unsigned long names; // fallback counter if getrandom fails
} Removal;

#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif

// Renames, to a name that nothing has yet.
static int rename_new(int from_fd, const char *from, int to_fd, const char *to, bool shared_root) {
#ifdef SYS_renameat2
  if (syscall(SYS_renameat2, from_fd, from, to_fd, to, RENAME_NOREPLACE) == 0) return 0;
  if (errno != ENOSYS && errno != EINVAL && errno != EOPNOTSUPP) return -1;
#endif
  // On a shared world-writable root (/tmp, /var/tmp, /dev/shm), refuse a non-atomic fstatat+renameat fallback.
  if (shared_root) {
    errno = ENOSYS;
    return -1;
  }
  // (a kernel or a file system that cannot say so itself on a private folder: the name is looked for first)
  struct stat st;
  if (fstatat(to_fd, to, &st, AT_SYMLINK_NOFOLLOW) == 0) {
    errno = EEXIST;
    return -1;
  }
  if (errno != ENOENT) return -1;
  return renameat(from_fd, from, to_fd, to);
}

// A folder that lies too deep is moved up into the folder that is being emptied under an unpredictable name.
static void rm_hoist(Removal *r, int parent_fd, const char *name) {
  if (r->top_fd < 0) return;
  static const char hex[] = "0123456789abcdef";
  for (int tries = 0; tries < 64; tries++) {
    uint8_t rnd[12];
    ssize_t got = getrandom(rnd, sizeof(rnd), 0);
    if (got != (ssize_t)sizeof(rnd)) {
      struct timespec ts = { 0, 0 };
      clock_gettime(CLOCK_MONOTONIC, &ts);
      uint64_t a = (uint64_t)ts.tv_nsec ^ ((uint64_t)getpid() << 32) ^ (uint64_t)(uintptr_t)pthread_self();
      uint64_t b = (uint64_t)ts.tv_sec ^ (++r->names * 0x9e3779b97f4a7c15ULL);
      memcpy(rnd, &a, 8);
      memcpy(rnd + 8, &b, 4);
    }
    char to[64];
    memcpy(to, ".io-gone.", 9);
    for (size_t i = 0; i < sizeof(rnd); i++) {
      to[9 + i * 2] = hex[rnd[i] >> 4];
      to[9 + i * 2 + 1] = hex[rnd[i] & 0x0f];
    }
    to[9 + sizeof(rnd) * 2] = '\0';
    if (rename_new(parent_fd, name, r->top_fd, to, r->shared_root) == 0) {
      r->done++;
      r->moved++;
      return;
    }
    if (errno != EEXIST) return;
  }
}

// Descriptor-relative recursive removal using O_NOFOLLOW + unlinkat so no worker-planted symlink can ever
// redirect root deletions outside the target directory (A1).
static void rm_tree_at(Removal *r, int parent_fd, const char *name, int depth) {
  if (!name || strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return;
  struct stat st;
  if (fstatat(parent_fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) return;
  if (!S_ISDIR(st.st_mode)) {
    if (unlinkat(parent_fd, name, 0) == 0) r->done++;
    return;
  }
  // (an empty folder goes at once, however deep it lies)
  if (unlinkat(parent_fd, name, AT_REMOVEDIR) == 0) {
    r->done++;
    return;
  }
  if (depth >= RM_DEPTH) {
    rm_hoist(r, parent_fd, name);
    return;
  }
  int dfd = openat(parent_fd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dfd >= 0) {
    DIR *d = fdopendir(dfd);
    if (d) {
      struct dirent *e;
      while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        rm_tree_at(r, dfd, e->d_name, depth + 1);
      }
      closedir(d); // also closes dfd
    } else {
      close(dfd);
    }
  }
  if (unlinkat(parent_fd, name, AT_REMOVEDIR) == 0) r->done++;
}

// Empties a folder: everything in it goes, however deep it lies (see `Removal`). True when nothing is left in it.
// It ends: each pass but the last takes something away, and there are RM_PASSES at most (a folder in it that
// another user's program keeps putting things into is one that stays, and is said to have stayed).
static bool rm_dir_contents_fd(int dir_fd) {
  Removal r = { .top_fd = dir_fd };
  for (int pass = 0; pass < RM_PASSES; pass++) {
    int dup_fd = fcntl(dir_fd, F_DUPFD_CLOEXEC, 3);
    if (dup_fd < 0) return false;
    DIR *d = fdopendir(dup_fd);
    if (!d) { close(dup_fd); return false; }
    rewinddir(d); // (the copy reads on where the pass before stopped: every pass reads from the start)
    unsigned long before = r.done, seen = 0;
    struct dirent *e;
    for (;;) {
      errno = 0;
      e = readdir(d);
      if (!e) break;
      if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
      seen++;
      rm_tree_at(&r, dir_fd, e->d_name, 0);
    }
    int rd_err = errno;
    closedir(d);
    if (rd_err != 0) return false;
    if (!seen) return true; // nothing is in it
    if (r.done == before) return false; // something is, and nothing could be done about it
  }
  return false;
}

// Recursively remove every entry owned by `uid` at any depth under `dir_fd`, descending only through O_NOFOLLOW
// directories and staying on the same filesystem (dev) to mirror `find -P -xdev -uid <uid> -delete`.
static void rm_owned_at(Removal *r, int dir_fd, dev_t root_dev, uid_t uid, int depth, bool *seen_owned, bool *ok) {
  if (depth > RM_DEPTH) return;
  int dup_fd = fcntl(dir_fd, F_DUPFD_CLOEXEC, 3);
  if (dup_fd < 0) { *ok = false; return; }
  DIR *d = fdopendir(dup_fd);
  if (!d) { close(dup_fd); *ok = false; return; }
  rewinddir(d); // (see `rm_dir_contents_fd`)
  struct dirent *e;
  for (;;) {
    errno = 0;
    e = readdir(d);
    if (!e) break;
    if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
    struct stat st;
    if (fstatat(dir_fd, e->d_name, &st, AT_SYMLINK_NOFOLLOW) != 0) continue;
    if (st.st_dev != root_dev) continue;
    if (st.st_uid == uid) {
      *seen_owned = true;
      rm_tree_at(r, dir_fd, e->d_name, depth + 1);
    } else if (S_ISDIR(st.st_mode)) {
      int child_fd = openat(dir_fd, e->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (child_fd >= 0) {
        struct stat cst;
        if (fstat(child_fd, &cst) == 0 && cst.st_dev == root_dev) {
          rm_owned_at(r, child_fd, root_dev, uid, depth + 1, seen_owned, ok);
        }
        close(child_fd);
      }
    }
  }
  int rd_err = errno;
  closedir(d);
  if (rd_err != 0) *ok = false;
}

static bool rm_owned_in_root(const char *root_path, uid_t uid) {
  int fd = open(root_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return errno == ENOENT;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISDIR(st.st_mode)) {
    close(fd);
    return false;
  }
  Removal r = { .top_fd = fd, .shared_root = true };
  bool clean = false;
  // (what lay too deep was moved up into this folder, the user's own still: it goes in the next pass)
  for (int pass = 0; pass < RM_PASSES; pass++) {
    unsigned long before = r.done;
    bool seen_owned = false, ok = true;
    rm_owned_at(&r, fd, st.st_dev, uid, 0, &seen_owned, &ok);
    if (!ok) { clean = false; break; }
    if (!seen_owned) { clean = true; break; }
    if (r.done == before) { clean = false; break; }
  }
  close(fd);
  return clean;
}

// What the worker of a pool slot left in the slot's own two folders goes, however deep it lies: its home
// (<homes>/subNN), and the folder its runner keeps its records in (<slots>/subNN), which is the worker's to write
// as well: all of it, not `runs` alone. Each is the slot's again as `io-agent ensure-pool` made it (the second: the
// worker's, read by `readers`, the group of the person's own agent, 2750). Every removal is descriptor-relative
// with O_NOFOLLOW + unlinkat, so a link the worker planted is taken away itself and never followed. Each folder
// is made the slot's alone before it is emptied, not after: a worker may have opened it to every user, and one of
// those could otherwise put something into it between its being found empty and its being closed, for the next
// parent's worker to find. False where something stayed, a folder could not be closed to others, or one could not
// be looked into: the slot has then not ended.
static bool wipe_pool_slot(const char *homes, const char *slots, const UserInfo *u, gid_t readers) {
  bool clean = true;
  int home_root = open(homes, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (home_root < 0) return false;
  int hfd = openat(home_root, u->name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (hfd < 0) {
    // (no folder by its name, or a link or a file: that goes, itself, and the home is made anew)
    Removal none = { .top_fd = -1 };
    rm_tree_at(&none, home_root, u->name, 0);
    if (mkdirat(home_root, u->name, 0700) != 0) clean = false;
    hfd = openat(home_root, u->name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  }
  if (hfd >= 0) {
    if (fchown(hfd, u->uid, u->gid) != 0 && geteuid() == 0) clean = false;
    if (fchmod(hfd, 0700) != 0) clean = false;
    if (!rm_dir_contents_fd(hfd)) clean = false;
    close(hfd);
  } else {
    clean = false;
  }
  close(home_root);
  int slots_root = open(slots, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (slots_root < 0) return clean && errno == ENOENT; // (no pool's folders at all: nothing of a worker's is there)
  int slot_fd = openat(slots_root, u->name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (slot_fd >= 0) {
    if (fchown(slot_fd, u->uid, readers) != 0 && geteuid() == 0) clean = false;
    if (fchmod(slot_fd, 02750) != 0) clean = false;
    if (!rm_dir_contents_fd(slot_fd)) clean = false;
    if (mkdirat(slot_fd, "runs", 0750) == 0) {
      if (fchownat(slot_fd, "runs", u->uid, readers, AT_SYMLINK_NOFOLLOW) != 0 && geteuid() == 0) clean = false;
      if (fchmodat(slot_fd, "runs", 0750, 0) != 0) clean = false;
    } else {
      clean = false;
    }
    close(slot_fd);
  } else if (errno != ENOENT) {
    clean = false;
  }
  close(slots_root);
  return clean;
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

static bool lr_init(LineReader *lr, int fd) {
  lr->fd = fd;
  lr->cap = 65536;
  lr->buf = malloc(lr->cap);
  lr->len = 0;
  return lr->buf != NULL;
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
  bool is_tier1 = u.uid >= AGENTS_FIRST && u.uid <= AGENTS_LAST;
  bool is_tier2 = u.uid >= POOL_FIRST && u.uid <= POOL_LAST;
  if (agent && !(is_tier1 || is_tier2)) {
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

  // Build final envp: default base env + overrides from request (unconditionally force DENO_DIR for agent runs).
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
      if (!entry) { send_error(conn, "out of memory"); goto cleanup; }
      snprintf(entry, sz, "%s=%s", def_k[i], def_v[i]);
      envp[ep++] = entry;
    }
  }
  if (agent) {
    const char *dd = getenv("DENO_DIR");
    if (!dd || !*dd) dd = "/var/cache/io-deno";
    size_t sz = 10 + strlen(dd);
    char *entry = malloc(sz);
    if (!entry) { send_error(conn, "out of memory"); goto cleanup; }
    snprintf(entry, sz, "DENO_DIR=%s", dd);
    envp[ep++] = entry;
  }
  for (int j = 0; j < nenv; j++) {
    if (agent && strcmp(ekeys[j], "DENO_DIR") == 0) continue;
    if (strcmp(ekeys[j], "PATH") == 0) path_val = evals[j];
    size_t sz = strlen(ekeys[j]) + 1 + strlen(evals[j]) + 1;
    char *entry = malloc(sz);
    if (!entry) { send_error(conn, "out of memory"); goto cleanup; }
    snprintf(entry, sz, "%s=%s", ekeys[j], evals[j]);
    envp[ep++] = entry;
  }
  envp[ep] = NULL;

  char exec_path[1024];
  resolve_exec(argv[0], path_val, exec_path, sizeof(exec_path));

  // Prebuild child error strings in parent so the fork child invokes only async-signal-safe syscalls.
  char chdir_err[512];
  int chdir_err_len = snprintf(chdir_err, sizeof(chdir_err), "io: %s may not enter %s\n", u.name, cwd);
  if (chdir_err_len < 0) chdir_err_len = 0;
  if ((size_t)chdir_err_len >= sizeof(chdir_err)) chdir_err_len = (int)sizeof(chdir_err) - 1;
  char exec_err[256];
  int exec_err_len = snprintf(exec_err, sizeof(exec_err), "io-guest: exec %s failed\n", argv[0]);
  if (exec_err_len < 0) exec_err_len = 0;
  if ((size_t)exec_err_len >= sizeof(exec_err)) exec_err_len = (int)sizeof(exec_err) - 1;

  int pin[2] = {-1, -1}, pout[2] = {-1, -1}, perr[2] = {-1, -1};
  if (pipe2(pin, O_CLOEXEC) < 0 || pipe2(pout, O_CLOEXEC) < 0 || pipe2(perr, O_CLOEXEC) < 0) {
    if (pin[0] >= 0) close(pin[0]);
    if (pin[1] >= 0) close(pin[1]);
    if (pout[0] >= 0) close(pout[0]);
    if (pout[1] >= 0) close(pout[1]);
    if (perr[0] >= 0) close(perr[0]);
    if (perr[1] >= 0) close(perr[1]);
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
    // Child: strictly async-signal-safe setup -> new session/pgrp, OOM score, stdio, fd close, privilege drop, chdir, execve.
    setsid();
    int ofd = open("/proc/self/oom_score_adj", O_WRONLY);
    if (ofd >= 0) { ssize_t r = write(ofd, "0\n", 2); (void)r; close(ofd); }
    dup2(pin[0], 0);
    dup2(pout[1], 1);
    dup2(perr[1], 2);
    close_fds_from(3, -1, -1);
    signal(SIGPIPE, SIG_DFL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);

    if (u.uid != getuid() || u.gid != getgid() || (getuid() == 0 && u.uid != 0)) {
      if (setgroups((size_t)u.ngroups, u.groups) != 0) _exit(126);
      if (setgid(u.gid) != 0) _exit(126);
      if (setuid(u.uid) != 0) _exit(126);
    }
    if (chdir(cwd) != 0) {
      if (agent) {
        ssize_t r = write(2, chdir_err, (size_t)chdir_err_len);
        (void)r;
        _exit(126);
      }
      if (chdir("/") != 0) _exit(126);
    }
    execve(exec_path, argv, envp);
    execve(argv[0], argv, envp);
    ssize_t r = write(2, exec_err, (size_t)exec_err_len);
    (void)r;
    _exit(127);
  }

  // Parent
  close(pin[0]);
  close(pout[1]);
  close(perr[1]);
  int pflags = fcntl(pin[1], F_GETFL, 0);
  if (pflags >= 0) fcntl(pin[1], F_SETFL, pflags | O_NONBLOCK);

  char started_msg[64];
  snprintf(started_msg, sizeof(started_msg), "{\"started\":%d}", (int)pid);
  bool conn_open = (write_all(conn, started_msg, strlen(started_msg)) == 0 && write_all(conn, "\n", 1) == 0);

  bool out_open = true, err_open = true, stdin_open = true, stdin_eof_pending = false, child_exited = false;
  int wstatus = 0;
  uint8_t rbuf[PIECE_BYTES];
  char b64buf[PIECE_BYTES * 2 + 32];
  int64_t kill_deadline = 0;

  uint8_t *in_q = NULL;
  size_t in_len = 0, in_cap = 0;

  if (!conn_open) {
    close(pin[1]); stdin_open = false;
    kill(-pid, SIGTERM);
    kill_deadline = now_ms() + 5000;
  }

  // Helper macro to enqueue decoded stdin bytes or close stdin on EOF (non-blocking, bounded).
  #define QUEUE_STDIN_LINE(LINEPTR) do { \
    char *inp_ = json_get_str((LINEPTR), "i"); \
    if (inp_) { \
      if (stdin_open && !stdin_eof_pending) { \
        size_t ilen_ = strlen(inp_); \
        uint8_t *dec_ = malloc(ilen_ + 4); \
        if (dec_) { \
          ssize_t dn_ = b64_decode(inp_, ilen_, dec_, ilen_ + 4); \
          if (dn_ > 0) { \
            size_t add_ = (size_t)dn_; \
            if (in_len + add_ <= STDIN_BUF_MAX) { \
              if (in_len + add_ > in_cap) { \
                size_t ncap_ = in_cap ? in_cap * 2 : 8192; \
                while (ncap_ < in_len + add_) ncap_ *= 2; \
                if (ncap_ > STDIN_BUF_MAX) ncap_ = STDIN_BUF_MAX; \
                uint8_t *nq_ = realloc(in_q, ncap_); \
                if (nq_) { in_q = nq_; in_cap = ncap_; } \
              } \
              if (in_q && in_len + add_ <= in_cap) { \
                memcpy(in_q + in_len, dec_, add_); \
                in_len += add_; \
              } \
            } \
          } \
          free(dec_); \
        } \
      } \
      free(inp_); \
    } else if (json_get_bool((LINEPTR), "eof", false)) { \
      stdin_eof_pending = true; \
      if (stdin_open && in_len == 0) { close(pin[1]); stdin_open = false; } \
    } else { \
      char *ks_ = json_get_str((LINEPTR), "kill"); \
      if (ks_) { \
        int s_ = parse_signal_name(ks_); \
        if (s_) kill(-pid, s_); \
        free(ks_); \
      } \
    } \
  } while (0)

  // Process any already-buffered lines in lr (e.g. client pipelined input+eof).
  while (conn_open) {
    uint8_t *nl = memchr(lr->buf, '\n', lr->len);
    if (!nl) break;
    size_t llen = (size_t)(nl - lr->buf);
    char *line = malloc(llen + 1);
    if (!line) break;
    memcpy(line, lr->buf, llen);
    line[llen] = '\0';
    size_t rem = lr->len - (llen + 1);
    memmove(lr->buf, nl + 1, rem);
    lr->len = rem;
    QUEUE_STDIN_LINE(line);
    free(line);
  }

  while (!child_exited || out_open || err_open) {
    if (!child_exited) {
      pid_t wr = waitpid(pid, &wstatus, WNOHANG);
      if (wr == pid) child_exited = true;
    }
    if (child_exited && !out_open && !err_open) break;

    struct pollfd pfds[4];
    pfds[0].fd = out_open ? pout[0] : -1;
    pfds[0].events = POLLIN;
    pfds[1].fd = err_open ? perr[0] : -1;
    pfds[1].events = POLLIN;
    pfds[2].fd = conn_open ? conn : -1;
    pfds[2].events = POLLIN;
    pfds[3].fd = (stdin_open && in_len > 0) ? pin[1] : -1;
    pfds[3].events = POLLOUT;

    int timeout = kill_deadline ? 100 : (!out_open && !err_open ? 50 : 200);
    int pr = poll(pfds, 4, timeout);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (kill_deadline && now_ms() >= kill_deadline) {
      kill(-pid, SIGKILL);
      kill_deadline = 0;
    }
    if (stdin_open && in_len > 0 && (pfds[3].revents & (POLLOUT | POLLERR | POLLHUP))) {
      ssize_t wn = write(pin[1], in_q, in_len);
      if (wn > 0) {
        size_t rem = in_len - (size_t)wn;
        if (rem > 0) memmove(in_q, in_q + wn, rem);
        in_len = rem;
        if (in_len == 0 && stdin_eof_pending) { close(pin[1]); stdin_open = false; }
      } else if (wn < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        close(pin[1]); stdin_open = false; in_len = 0;
      }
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
        if (write_all(conn, sb.buf, sb.len) < 0) {
          conn_open = false;
          if (stdin_open) { close(pin[1]); stdin_open = false; }
          kill(-pid, SIGTERM);
          if (!kill_deadline) kill_deadline = now_ms() + 5000;
        }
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
        if (write_all(conn, sb.buf, sb.len) < 0) {
          conn_open = false;
          if (stdin_open) { close(pin[1]); stdin_open = false; }
          kill(-pid, SIGTERM);
          if (!kill_deadline) kill_deadline = now_ms() + 5000;
        }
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
      ssize_t n = lr->cap > lr->len ? read(conn, lr->buf + lr->len, lr->cap - lr->len) : -1;
      if (n <= 0) {
        conn_open = false;
        if (stdin_open) { close(pin[1]); stdin_open = false; }
        kill(-pid, SIGTERM);
        if (!kill_deadline) kill_deadline = now_ms() + 5000;
      } else {
        lr->len += (size_t)n;
        uint8_t *nl;
        while ((nl = memchr(lr->buf, '\n', lr->len)) != NULL) {
          size_t llen = (size_t)(nl - lr->buf);
          char *line = malloc(llen + 1);
          if (!line) { conn_open = false; break; }
          memcpy(line, lr->buf, llen);
          line[llen] = '\0';
          size_t rem = lr->len - (llen + 1);
          memmove(lr->buf, nl + 1, rem);
          lr->len = rem;
          QUEUE_STDIN_LINE(line);
          free(line);
        }
      }
    }
  }
  #undef QUEUE_STDIN_LINE

  free(in_q);
  if (stdin_open) close(pin[1]);
  if (out_open) close(pout[0]);
  if (err_open) close(perr[0]);

  if (!child_exited) {
    kill(-pid, SIGKILL);
    while (waitpid(pid, &wstatus, 0) < 0 && errno == EINTR) {}
  } else {
    kill(-pid, SIGKILL);
  }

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
  if (had < 0) {
    send_error(conn, "cannot inspect /proc");
    return;
  }
  for (int i = 0; i < 50; i++) {
    int cur = count_user_procs(u.uid);
    if (cur <= 0) break;
    pid_t p = fork();
    if (p == 0) {
      int ofd = open("/proc/self/oom_score_adj", O_WRONLY);
      if (ofd >= 0) { ssize_t r = write(ofd, "0\n", 2); (void)r; close(ofd); }
      close_fds_from(3, -1, -1);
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
  int left = count_user_procs(u.uid);
  if (left != 0) {
    send_error(conn, left < 0 ? "cannot inspect /proc" : "user still has processes running");
    return;
  }
  // Wipe reusable Tier-2 pool slot (sub01..sub32) home, transcripts, and scratch files only after 0 processes remain.
  // All removals use descriptor-relative O_NOFOLLOW + unlinkat so worker-planted symlinks are never followed.
  if (u.uid >= POOL_FIRST && u.uid <= POOL_LAST) {
    char expected_home[96];
    snprintf(expected_home, sizeof(expected_home), "/home/%s", u.name);
    if (strchr(u.name, '/') != NULL || strcmp(u.home, expected_home) != 0) {
      send_error(conn, "invalid pool slot home directory");
      return;
    }
    UserInfo cora_u;
    gid_t readers = lookup_user("cora", &cora_u) ? cora_u.gid : u.gid;
    bool clean = wipe_pool_slot("/home", "/var/lib/io-agents", &u, readers);
    if (!rm_owned_in_root("/tmp", u.uid)) clean = false;
    if (!rm_owned_in_root("/var/tmp", u.uid)) clean = false;
    if (!rm_owned_in_root("/dev/shm", u.uid)) clean = false;
    // (something of the last worker's is still in the slot's folders: it is not said to have ended, and whoever
    // asked gives the slot to nobody until it has)
    if (!clean) {
      send_error(conn, "the pool slot's folders could not be cleared");
      return;
    }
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
    // Close all unrelated daemon/listener/waiting fds before dropping privileges and splicing.
    close_fds_from(3, conn, -1);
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
    if (strlen(found->path) >= sizeof(sa.sun_path)) _exit(1);
    memcpy(sa.sun_path, found->path, strlen(found->path) + 1);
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
  bool has_group = sp->group[0] != '\0';
  gid_t group_gid = u.gid;
  if (has_group && !lookup_group(sp->group, &group_gid)) {
    fprintf(stderr, "io-guest: way %s: unknown group %s\n", sp->name, sp->group);
    return NULL;
  }
  if (strlen(sp->path) >= SUN_PATH_MAX) {
    fprintf(stderr, "io-guest: way %s: socket path exceeds sun_path limit\n", sp->name);
    return NULL;
  }
  char dir[128];
  snprintf(dir, sizeof(dir), "%s", sp->path);
  char *slash = strrchr(dir, '/');
  if (!slash || slash == dir) return NULL;
  *slash = '\0';

  struct stat dst;
  if (lstat(dir, &dst) == 0) {
    if (S_ISLNK(dst.st_mode) || !S_ISDIR(dst.st_mode)) {
      fprintf(stderr, "io-guest: way %s: refusing non-directory/symlink parent %s\n", sp->name, dir);
      return NULL;
    }
  } else if (mkdir(dir, 0700) != 0 && errno != EEXIST) {
    fprintf(stderr, "io-guest: way %s mkdir(%s): %s\n", sp->name, dir, strerror(errno));
    return NULL;
  }
  unlink(sp->path);
  if (has_group) {
    if (chown(dir, 0, group_gid) != 0) { /* ignore if non-root test */ }
    chmod(dir, 0750);
  } else {
    if (chown(dir, 0, u.gid) != 0) { /* ignore if non-root test */ }
    chmod(dir, 0710);
  }

  int lfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (lfd < 0) return NULL;
  struct sockaddr_un sa;
  memset(&sa, 0, sizeof(sa));
  sa.sun_family = AF_UNIX;
  memcpy(sa.sun_path, sp->path, strlen(sp->path) + 1);
  if (bind(lfd, (struct sockaddr *)&sa, sizeof(sa)) < 0 || listen(lfd, 64) < 0) {
    fprintf(stderr, "io-guest: way %s bind(%s): %s\n", sp->name, sp->path, strerror(errno));
    close(lfd);
    return NULL;
  }
  if (has_group) {
    if (chown(sp->path, 0, group_gid) != 0) { /* ignore if non-root test */ }
    chmod(sp->path, 0660);
  } else {
    if (chown(sp->path, u.uid, u.gid) != 0) { /* ignore if non-root test */ }
    chmod(sp->path, 0600);
  }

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
    WaitingConn *wc = &g_waiting[g_nwaiting];
    if (!gen_uuid(wc->id)) {
      pthread_mutex_unlock(&g_ways_mu);
      close(cfd);
      continue;
    }
    g_nwaiting++;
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
  if (!lr_init(&lr, conn)) { close(conn); return NULL; }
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
    static char *const a_sys[] = {"systemctl", "poweroff", NULL};
    static char *const a_pwr[] = {"poweroff", NULL};
    static char *const a_env[] = {"PATH=/usr/sbin:/usr/bin:/sbin:/bin", NULL};
    pid_t p = fork();
    if (p == 0) {
      close_fds_from(3, -1, -1);
      execve("/usr/bin/systemctl", a_sys, a_env);
      execve("/sbin/poweroff", a_pwr, a_env);
      execve("/usr/sbin/poweroff", a_pwr, a_env);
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
  memset(out, 0, sizeof(*out));
  const char *c1 = strchr(s, ':');
  if (!c1) return false;
  const char *c2 = strchr(c1 + 1, ':');
  if (!c2) return false;
  const char *c3 = strchr(c2 + 1, ':');
  size_t nlen = (size_t)(c1 - s);
  size_t plen = (size_t)(c2 - (c1 + 1));
  size_t ulen = c3 ? (size_t)(c3 - (c2 + 1)) : strlen(c2 + 1);
  if (nlen == 0 || nlen >= sizeof(out->name) || plen == 0 || plen >= sizeof(out->path) || plen >= SUN_PATH_MAX || ulen == 0 || ulen >= sizeof(out->user)) {
    return false;
  }
  memcpy(out->name, s, nlen); out->name[nlen] = '\0';
  memcpy(out->path, c1 + 1, plen); out->path[plen] = '\0';
  memcpy(out->user, c2 + 1, ulen); out->user[ulen] = '\0';
  if (c3) {
    size_t glen = strlen(c3 + 1);
    if (glen == 0 || glen >= sizeof(out->group) || strchr(c3 + 1, ':')) return false;
    memcpy(out->group, c3 + 1, glen + 1);
  }
  return true;
}

int main(int argc, char **argv) {
  umask(077);
  signal(SIGPIPE, SIG_IGN);
  struct rlimit rl;
  if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur < 16384) {
    rl.rlim_cur = (rl.rlim_max != RLIM_INFINITY && rl.rlim_max < 16384) ? rl.rlim_max : 16384;
    setrlimit(RLIMIT_NOFILE, &rl);
  }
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
    fprintf(stderr, "usage: io-guest (--port 1..1023 | --unix /path/to.sock) [--way name:path:user[:group]] [--service name:path:user]\n");
    return 2;
  }
  if (unix_path && strlen(unix_path) >= SUN_PATH_MAX) {
    fprintf(stderr, "io-guest: --unix socket path exceeds sun_path limit\n");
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
    memcpy(sa.sun_path, unix_path, strlen(unix_path) + 1);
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
