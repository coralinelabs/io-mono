// io-scope: runs a command so that it, and everything it starts,
//  - can neither connect to abstract Unix sockets created outside it (an X server, a desktop session's buses) nor
//    signal processes outside it (Landlock scoping, Linux 6.12+). Abstract sockets belong to a network: a sandbox
//    and the daemon are each in one of their own, where the desktop's are not; the gateway's container is on the
//    computer's, and without this a program there could reach the person's desktop session;
//  - cannot use the kernel's key store at all. Inside the sandbox a process is still the person's user as the kernel
//    sees it, and that user's keys (Kerberos tickets, disk and share credentials) are kept by user, not by namespace;
//  - cannot reach a few parts of the kernel that nothing in a sandbox needs and that have been ways out of one before
//    (bpf, perf events, userfaultfd, io_uring, kexec, opening files by handle);
//  - makes its system calls the computer's own way and no other. The kernel takes the same calls under other numbers
//    from other kinds of program (32-bit ones, and any program through the old 32-bit gate, int 0x80): a list of
//    numbers holds for one kind, so there is one list, and a call made any other way ends the program.
// And it gives the program what it is to have in its environment beside the sandbox's usual one (`--env`), which comes
// on its input, never in the environment or on the command line of a process outside the sandbox: those the computer
// shows to the person's account, and the computer's own loader and shell act on some names (a launcher outside that is
// not static would run what such a name says, before there is any sandbox).
// Fails closed: if the kernel cannot do it, or what came on its input is not that, nothing runs.
//   cc -O2 -o tools/io-scope tools/io-scope.c        io-scope [--env | --env-input] <command> [args...]
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

// Older userspace UAPI headers (e.g. Ubuntu 24.04 linux-libc-dev on a 6.12+ kernel) predate Landlock ABI v6.
// The runtime ABI check below still fails closed unless the running kernel implements ABI >= 6.
#ifndef LANDLOCK_CREATE_RULESET_VERSION
#define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
#endif
#ifndef LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define LANDLOCK_SCOPE_SIGNAL (1ULL << 1)
struct io_landlock_ruleset_attr {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
  uint64_t scoped;
};
#else
#define io_landlock_ruleset_attr landlock_ruleset_attr
#endif

// one system call refused with an error: if it is this number, answer; otherwise go on to the next line
#define REFUSE(nr, err) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (err))

#if defined(__x86_64__)
#define NATIVE AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define NATIVE AUDIT_ARCH_AARCH64
#else
#error "io-scope knows x86_64 and aarch64"
#endif

static int refuse_calls(void) {
  struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS), // a call made another kind of program's way: it ends here
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
    // (x32: the same calls under yet other numbers, from programs of this same kind. "Not there", every one of them,
    // which is what a kernel built without them answers)
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
#endif
    REFUSE(SYS_keyctl, EPERM),
    REFUSE(SYS_add_key, EPERM),
    REFUSE(SYS_request_key, EPERM),
    REFUSE(SYS_bpf, EPERM),
    REFUSE(SYS_perf_event_open, EPERM),
    REFUSE(SYS_userfaultfd, EPERM),
    REFUSE(SYS_kexec_load, EPERM),
    REFUSE(SYS_kexec_file_load, EPERM),
    REFUSE(SYS_open_by_handle_at, EPERM),
    REFUSE(SYS_io_uring_setup, ENOSYS), // "not there": programs that try it fall back to the ordinary calls
    REFUSE(SYS_io_uring_enter, ENOSYS),
    REFUSE(SYS_io_uring_register, ENOSYS),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {.len = (unsigned short)(sizeof filter / sizeof filter[0]), .filter = filter};
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog);
}

// What a program is given beside the environment of this process (the sandbox's usual one, which is Io's and the
// same for every program of a kind): NAME=VALUE pairs on descriptor 0, each ended by a NUL, and an empty one (a NUL
// alone) after the last, at most ENV_MOST bytes and PAIRS pairs. A pair of a name the environment has takes its place.
// `input`: what follows the pairs on descriptor 0 is the program's own input, so nothing beyond them is read (they are
// read a byte at a time); otherwise descriptor 0 is /dev/null for the program.
#define ENV_MOST (512 * 1024)
#define PAIRS 256
#define OWN 64
static char given[ENV_MOST];
static char *env[OWN + PAIRS + 1];
extern char **environ;

static int named(const char *pair) {
  if (!((*pair >= 'A' && *pair <= 'Z') || (*pair >= 'a' && *pair <= 'z') || *pair == '_')) return 0;
  for (pair++; *pair != '='; pair++) {
    if (!((*pair >= 'A' && *pair <= 'Z') || (*pair >= 'a' && *pair <= 'z') || (*pair >= '0' && *pair <= '9') || *pair == '_')) return 0;
  }
  return 1;
}

static int take_env(int input) {
  size_t have = 0, from = 0, n = 0, own = 0;
  for (char **e = environ; *e; e++) {
    if (own == OWN) return fprintf(stderr, "io-scope: more than %d variables of its own\n", OWN), -1;
    env[own++] = *e;
  }
  n = own;
  for (;;) {
    if (have == ENV_MOST) return fprintf(stderr, "io-scope: more than %d bytes of environment on its input\n", ENV_MOST), -1;
    ssize_t got = read(0, given + have, input ? 1 : ENV_MOST - have);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) return fprintf(stderr, "io-scope: its input ended before the environment it was to be given did\n"), -1;
    for (size_t i = have, end = have + (size_t)got; i < end; i++) {
      if (given[i]) continue;
      if (i == from) goto whole; // (the empty pair: that was all of it)
      char *pair = given + from;
      if (!named(pair)) return fprintf(stderr, "io-scope: what came on its input is not NAME=VALUE\n"), -1;
      if (n - own == PAIRS) return fprintf(stderr, "io-scope: more than %d variables on its input\n", PAIRS), -1;
      size_t len = (size_t)(strchr(pair, '=') - pair) + 1, at = 0;
      while (at < n && strncmp(env[at], pair, len)) at++;
      env[at] = pair;
      if (at == n) n++;
      from = i + 1;
    }
    have += (size_t)got;
  }
whole:
  env[n] = NULL;
  environ = env; // (so the program is also looked for by the search path it is given)
  if (!input) {
    int null = open("/dev/null", O_RDONLY | O_CLOEXEC);
    if (null < 0 || dup2(null, 0) < 0) return perror("io-scope: /dev/null"), -1;
    close(null);
  }
  return 0;
}

int main(int argc, char **argv) {
  int with = argc > 1 && (!strcmp(argv[1], "--env") || !strcmp(argv[1], "--env-input"));
  if (argc < 2 + with) {
    fprintf(stderr, "usage: io-scope [--env | --env-input] <command> [args...]\n");
    return 2;
  }
  if (with && take_env(!strcmp(argv[1], "--env-input"))) return 1;
  argv += with;
  long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 6) {
    fprintf(stderr, "io-scope: this kernel's Landlock (ABI %ld) cannot scope abstract sockets; refusing to run\n", abi);
    return 1;
  }
  struct io_landlock_ruleset_attr attr = {.scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL};
  long fd = syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
  if (fd < 0 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || syscall(SYS_landlock_restrict_self, fd, 0)) {
    perror("io-scope");
    return 1;
  }
  close((int)fd);
  if (refuse_calls()) {
    perror("io-scope: seccomp");
    return 1;
  }
  execvp(argv[1], argv + 1);
  perror("io-scope: exec");
  return 127;
}
