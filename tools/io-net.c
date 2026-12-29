// io-net: what the wall needs done in a sandbox's own network, and no runtime does.
// A sandbox has a network of its own with nothing in it but itself. Every TCP connection a program inside makes to
// anywhere else is turned, by the kernel, to one local port, and so is every DNS question. `io-net hold`, which runs
// in that network, takes each one, asks the kernel where it was meant to go, and hands it to Io's gateway on the host
// over a Unix socket. The gateway decides (it refuses the computer's own services and the local network) and makes
// the connection. So the sandbox reaches what the gateway lets it reach and nothing else, whatever runs inside.
// The other way: a program of the sandbox that the box talks to (the harness, files, terminal, screen) listens on
// the sandbox's own loopback, and `hold` gives it a Unix socket outside (the door says which port, on its input).
//   io-net hold GATEWAY DIR [GUEST]
//                                in the sandbox's network: the pipe to the gateway (a Unix socket at GATEWAY), and
//                                Unix sockets in DIR for services inside. Lines on its input:
//                                "bridge NAME PORT" (DIR/NAME.sock leads to 127.0.0.1:PORT from now on),
//                                "unbridge NAME". It ends when its input does. GUEST: the sandbox is a machine of its
//                                own behind a device of this network, at that address: what the kernel turns here
//                                from the device is taken at the device's address, and a bridge leads to GUEST:PORT.
//   io-net tap NAME -- program [args...]
//                                in the sandbox's network: opens that network's device NAME (a tap the door made
//                                when it set the network up) and runs the program with it as descriptor 3. The
//                                program (a machine's monitor) is given the one device, and no way to make another.
//   io-net enter PID [admin] -- program [args...]
//                                from outside, as the same user: joins the user namespace that owns PID's network,
//                                and that network, and runs the program there. `admin`: the program may set that
//                                network up (CAP_NET_ADMIN there, and no other capability). PID may be the process
//                                that built the sandbox (bubblewrap, which stays outside): the first process below
//                                it that has a network other than the caller's is the one that is meant.
// It decides nothing. `hold` is a pipe: the gateway believes nothing it says, and a program that took it over would
// have gained the gateway's own answer and no more. `enter` only goes where its caller, the same user, already could.
//   cc -O2 -o tools/io-net tools/io-net.c
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <linux/if.h>
#include <linux/if_tun.h>
#include <linux/netfilter_ipv4.h>
#include <linux/nsfs.h>
#include <netinet/in.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#define TCP_PORT 15001 // where the kernel turns the sandbox's TCP connections to (the door's rules name the same)
#define DNS_PORT 15053 // ...and its DNS questions
#define CHILDREN 512   // connections and questions under way at once: one more is closed at once
#define BRIDGES 8
#define PIECE 65536

static void die(const char *what) {
  fprintf(stderr, "io-net: %s: %s\n", what, strerror(errno));
  exit(1);
}

static int write_all(int fd, const char *buf, size_t n) {
  while (n) {
    ssize_t w = write(fd, buf, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    buf += w, n -= (size_t)w;
  }
  return 0;
}

static int read_all(int fd, char *buf, size_t n) {
  while (n) {
    ssize_t r = read(fd, buf, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    buf += r, n -= (size_t)r;
  }
  return 0;
}

// A piece one side said, given to the other no faster than the other takes it. While it waits for the other to take
// it, the side that said it is watched for nothing but hanging up altogether: then there is nobody to give the rest
// to, nor to hear it from, and it is over. (`watch` is 0 when the other side had ended first: the end was passed on to
// this side then, and a hangup seen here now can be no more than its own last word after that.)
static int pass(int from, int to, const char *buf, size_t n, int watch) {
  while (n) {
    ssize_t w = send(to, buf, n, MSG_DONTWAIT | MSG_NOSIGNAL);
    if (w > 0) {
      buf += w, n -= (size_t)w;
      continue;
    }
    if (w < 0 && errno == EINTR) continue;
    if (w == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) return -1;
    struct pollfd q[2] = {{.fd = to, .events = POLLOUT}, {.fd = from, .events = 0}};
    if (poll(q, 2, -1) < 0 && errno != EINTR) return -1;
    if (q[0].revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
    if (watch && (q[1].revents & (POLLERR | POLLHUP | POLLNVAL))) return -1;
  }
  return 0;
}

// Two connections as one: what either says goes to the other, in order, no faster than the other takes it (a side
// that does not read is waited for, and nothing is held for it but one piece). An end on one side is passed on as
// an end; when both have ended, it is over. A side that has hung up altogether, and not just said its last word,
// waits for no answer: then it is over at once, whatever the other side is still doing, and the place is free
// (a caller that gave up on a service which answers late would otherwise keep its place until that service did
// answer, and so many of those are all the places there are). A side that has said its last word is still looked
// at, for its hangup alone, which is reported whatever is asked: a caller that hangs up says its last word a moment
// before it is gone (its write end is shut first, then the rest), and one looked at no more from that moment would
// keep its place for good, if the service never answered.
static void relay(int a, int b) {
  static char buf[PIECE];
  struct pollfd p[2] = {{.fd = a, .events = POLLIN}, {.fd = b, .events = POLLIN}};
  int open = 2;
  while (open) {
    if (poll(p, 2, -1) < 0) {
      if (errno == EINTR) continue;
      return;
    }
    for (int i = 0; i < 2; i++) {
      if (!p[i].events) { // (ended: only its hangup is news)
        if (p[i].revents & (POLLHUP | POLLERR | POLLNVAL)) return;
        continue;
      }
      if (!(p[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
      int other = i ? a : b;
      ssize_t n = read(p[i].fd, buf, sizeof buf);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) {
        if (n < 0 || (p[i].revents & (POLLHUP | POLLERR))) return;
        shutdown(other, SHUT_WR);
        p[i].events = 0;
        open--;
      } else if (pass(p[i].fd, other, buf, (size_t)n, p[1 - i].events != 0)) {
        return;
      }
    }
  }
}

static int unix_socket(const char *path, struct sockaddr_un *at) {
  if (strlen(path) >= sizeof at->sun_path) {
    errno = ENAMETOOLONG;
    return -1;
  }
  memset(at, 0, sizeof *at);
  at->sun_family = AF_UNIX;
  strcpy(at->sun_path, path);
  return socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
}

static int dial_unix(const char *path) {
  struct sockaddr_un at;
  int s = unix_socket(path, &at);
  if (s >= 0 && connect(s, (struct sockaddr *)&at, sizeof at)) {
    close(s);
    return -1;
  }
  return s;
}

static int listen_unix(const char *path) {
  struct sockaddr_un at;
  int s = unix_socket(path, &at);
  if (s < 0) return -1;
  unlink(path);
  if (bind(s, (struct sockaddr *)&at, sizeof at) || listen(s, 64)) {
    close(s);
    return -1;
  }
  return s;
}

// Where the sandbox is, seen from this network: on its loopback (the sandbox's programs run in this very network), or
// at the address of the machine behind this network's device (`hold … GUEST`).
static in_addr_t guest = 0;

static struct sockaddr_in loopback(int port) {
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((unsigned short)port)};
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return at;
}

static int listen_inet(int type, int port) {
  struct sockaddr_in at = loopback(port);
  if (guest) at.sin_addr.s_addr = htonl(INADDR_ANY); // (what the kernel turns here from the device arrives at the device's address)
  int s = socket(AF_INET, type | SOCK_CLOEXEC, 0), on = 1;
  if (s < 0) return -1;
  // Never set SO_REUSEADDR on UDP sockets (prevents same-UID UDP DNS listener hijacking on port 15053).
  if (type == SOCK_STREAM) setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
  if (bind(s, (struct sockaddr *)&at, sizeof at) || (type == SOCK_STREAM && listen(s, 128))) {
    close(s);
    return -1;
  }
  return s;
}

// (a connection refused is said the way a refusal sounds: reset, not a quiet end)
static void reset(int c) {
  struct linger now = {.l_onoff = 1, .l_linger = 0};
  setsockopt(c, SOL_SOCKET, SO_LINGER, &now, sizeof now);
  close(c);
}

// One TCP connection of the sandbox's: where it was meant to go, said to the gateway, and then the two as one.
static void outward(int c, const char *gateway) {
  struct sockaddr_in to;
  socklen_t len = sizeof to;
  // (one made straight to this port was meant for nobody)
  if (getsockopt(c, SOL_IP, SO_ORIGINAL_DST, &to, &len) || ((guest || to.sin_addr.s_addr == htonl(INADDR_LOOPBACK)) && ntohs(to.sin_port) == TCP_PORT)) {
    reset(c);
    return;
  }
  int g = dial_unix(gateway);
  char head[64], ip[INET_ADDRSTRLEN], ok[3];
  if (g < 0 || !inet_ntop(AF_INET, &to.sin_addr, ip, sizeof ip)) {
    reset(c);
    return;
  }
  int n = snprintf(head, sizeof head, "tcp %s %d\n", ip, ntohs(to.sin_port));
  alarm(40); // the gateway's yes or no comes within its own time for making a connection, or not at all
  if (write_all(g, head, (size_t)n) || read_all(g, ok, 3) || memcmp(ok, "ok\n", 3)) {
    reset(c);
    return;
  }
  alarm(0);
  relay(c, g);
}

// One DNS question: to the gateway whole, and its answer back to whoever asked.
static void question(int d, const char *q, size_t n, const struct sockaddr_in *from, const char *gateway) {
  static char answer[PIECE];
  char head[32];
  unsigned char size[2];
  int g = dial_unix(gateway);
  if (g < 0) return;
  alarm(15);
  int h = snprintf(head, sizeof head, "dns %zu\n", n);
  if (write_all(g, head, (size_t)h) || write_all(g, q, n) || read_all(g, (char *)size, 2)) return;
  size_t len = (size_t)size[0] << 8 | size[1];
  if (!len || read_all(g, answer, len)) return;
  sendto(d, answer, len, 0, (const struct sockaddr *)from, sizeof *from);
}

// A connection from outside to a service inside: to that service's port on the sandbox's loopback (or on the
// machine that is the sandbox).
static void inward(int c, int port) {
  struct sockaddr_in at = loopback(port);
  if (guest) at.sin_addr.s_addr = guest;
  int s = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s < 0 || connect(s, (struct sockaddr *)&at, sizeof at)) return;
  relay(c, s);
}

struct bridge {
  char name[32];
  int port, fd;
};

static int named(const char *s) {
  size_t n = strlen(s);
  if (!n || n > 24) return 0;
  for (size_t i = 0; i < n; i++) {
    if (!((s[i] >= 'a' && s[i] <= 'z') || s[i] == '-')) return 0;
  }
  return 1;
}

// Whatever this process could do to the network it is in, it gives up before it takes its first connection: it is
// a pipe, and stays one whoever comes to steer it.
static void powerless(void) {
  struct __user_cap_header_struct head = {.version = _LINUX_CAPABILITY_VERSION_3};
  struct __user_cap_data_struct none[2] = {{0}, {0}};
  for (int cap = 0; cap <= CAP_LAST_CAP; cap++) prctl(PR_CAPBSET_DROP, cap, 0, 0, 0); // (where it may not, it had none to give up)
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || syscall(SYS_capset, &head, none)) die("giving up its capabilities");
}

static int hold(const char *gateway, const char *dir) {
  struct bridge bridges[BRIDGES];
  struct pollfd p[3 + BRIDGES];
  char line[256];
  size_t have = 0;
  int children = 0;
  for (int i = 0; i < BRIDGES; i++) bridges[i].fd = -1, bridges[i].name[0] = 0;
  signal(SIGPIPE, SIG_IGN);
  umask(077);
  powerless();
  int tcp = listen_inet(SOCK_STREAM, TCP_PORT), dns = listen_inet(SOCK_DGRAM, DNS_PORT);
  if (tcp < 0 || dns < 0) die("listening in the sandbox's network");
  printf("holding\n");
  fflush(stdout);
  for (;;) {
    while (waitpid(-1, NULL, WNOHANG) > 0) children--;
    p[0] = (struct pollfd){.fd = 0, .events = POLLIN};
    p[1] = (struct pollfd){.fd = tcp, .events = POLLIN};
    p[2] = (struct pollfd){.fd = dns, .events = POLLIN};
    for (int i = 0; i < BRIDGES; i++) p[3 + i] = (struct pollfd){.fd = bridges[i].fd, .events = POLLIN};
    if (poll(p, 3 + BRIDGES, 1000) < 0) {
      if (errno == EINTR) continue;
      die("poll");
    }
    if (p[0].revents) { // the door's word: which service is where; its end is this program's end
      ssize_t n = read(0, line + have, sizeof line - 1 - have);
      if (n <= 0) return 0;
      have += (size_t)n;
      line[have] = 0;
      for (char *nl; (nl = strchr(line, '\n'));) {
        char verb[16], name[32], path[108];
        int port = 0;
        *nl = 0;
        int got = sscanf(line, "%15s %31s %d", verb, name, &port);
        if (got >= 2 && named(name) && snprintf(path, sizeof path, "%s/%s.sock", dir, name) < (int)sizeof path) {
          int at = -1;
          for (int i = 0; i < BRIDGES; i++) {
            if (!strcmp(bridges[i].name, name)) at = i;
          }
          for (int i = 0; at < 0 && i < BRIDGES; i++) {
            if (!bridges[i].name[0]) at = i;
          }
          if (at >= 0) { // (a service that moved has a new socket: nothing that waited at the old one reaches the new port)
            if (bridges[at].fd >= 0) close(bridges[at].fd);
            unlink(path);
            bridges[at].fd = -1, bridges[at].name[0] = 0;
            if (!strcmp(verb, "bridge") && got == 3 && port > 0 && port < 65536) {
              int fd = listen_unix(path);
              if (fd >= 0) bridges[at].fd = fd, bridges[at].port = port, strcpy(bridges[at].name, name);
              printf("%s %s\n", fd >= 0 ? "bridged" : "failed", name);
            } else {
              printf("unbridged %s\n", name);
            }
            fflush(stdout);
          }
        }
        have -= (size_t)(nl + 1 - line);
        memmove(line, nl + 1, have + 1);
      }
      if (have == sizeof line - 1) have = 0; // (a line longer than any of the door's: dropped)
    }
    for (int k = 1; k < 3 + BRIDGES; k++) {
      if (!(p[k].revents & POLLIN)) continue;
      static char q[4096];
      struct sockaddr_in from;
      socklen_t flen = sizeof from;
      ssize_t n = 0;
      int c = -1;
      if (k == 2) {
        n = recvfrom(dns, q, sizeof q, 0, (struct sockaddr *)&from, &flen);
        if (n <= 0) continue;
      } else {
        c = accept4(p[k].fd, NULL, NULL, SOCK_CLOEXEC);
        if (c < 0) continue;
      }
      if (children >= CHILDREN) {
        if (c >= 0) reset(c);
        continue;
      }
      pid_t pid = fork();
      if (pid == 0) {
        close(0);
        close(tcp);
        if (k != 2) close(dns);
        for (int i = 0; i < BRIDGES; i++) if (bridges[i].fd >= 0) close(bridges[i].fd);
        if (k == 1) outward(c, gateway);
        else if (k == 2) question(dns, q, (size_t)n, &from, gateway);
        else inward(c, bridges[k - 3].port);
        _exit(0);
      }
      if (pid > 0) children++;
      if (c >= 0) close(c);
    }
  }
}

// The network of `pid` if it is another than this process's own, else that of the first process below it for which
// that holds (whoever builds a sandbox stays outside it, and what it started is inside).
static int network_of(int pid, ino_t mine, int depth) {
  char path[96];
  struct stat st;
  snprintf(path, sizeof path, "/proc/%d/ns/net", pid);
  int net = open(path, O_RDONLY | O_CLOEXEC);
  if (net >= 0 && !fstat(net, &st) && st.st_ino != mine) return net;
  if (net >= 0) close(net);
  if (depth >= 4) return -1;
  snprintf(path, sizeof path, "/proc/%d/task/%d/children", pid, pid);
  FILE *f = fopen(path, "re");
  if (!f) return -1;
  int child, found = -1;
  while (found < 0 && fscanf(f, "%d", &child) == 1) found = network_of(child, mine, depth + 1);
  fclose(f);
  return found;
}

static int enter(int argc, char **argv) {
  int admin = argc > 1 && !strcmp(argv[1], "admin"), first = admin ? 3 : 2;
  struct stat own;
  if (argc <= first || strcmp(argv[first - 1], "--")) {
    fprintf(stderr, "usage: io-net enter PID [admin] -- program [args...]\n");
    return 2;
  }
  if (stat("/proc/self/ns/net", &own)) die("/proc/self/ns/net");
  int net = network_of(atoi(argv[0]), own.st_ino, 0);
  if (net < 0) {
    fprintf(stderr, "io-net: process %s has no network of its own, and nothing below it has\n", argv[0]);
    return 1;
  }
  // the user namespace that network belongs to (a sandbox's own may be one inside it, which has no say over it)
  int user = ioctl(net, NS_GET_USERNS);
  if (user < 0) die("finding whose network that is");
  if (setns(user, CLONE_NEWUSER)) die("joining that network's user namespace");
  if (setns(net, CLONE_NEWNET)) die("joining that network");
  if (admin) {
    // of everything this process may now do there, it keeps the one thing, also across the program it becomes
    struct __user_cap_header_struct head = {.version = _LINUX_CAPABILITY_VERSION_3};
    struct __user_cap_data_struct caps[2] = {{0}, {0}};
    for (int cap = 0; cap <= CAP_LAST_CAP; cap++) {
      if (cap != CAP_NET_ADMIN && prctl(PR_CAPBSET_DROP, cap, 0, 0, 0) && errno != EINVAL) die("letting go of a capability");
    }
    caps[0].effective = caps[0].permitted = caps[0].inheritable = 1u << CAP_NET_ADMIN;
    if (syscall(SYS_capset, &head, caps) || prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CAP_NET_ADMIN, 0, 0)) die("keeping the one capability");
  }
  execvp(argv[first], argv + first);
  die(argv[first]);
  return 127;
}

// The network's device for a machine, as descriptor 3 of the program this becomes. The device is there already (the
// door made it, with its address, when it set the network up): this opens it and nothing else, and what it becomes
// needs neither the devices' folder nor any say over the network.
static int tap(int argc, char **argv) {
  struct ifreq ifr;
  if (argc < 3 || strcmp(argv[1], "--") || !argv[0][0] || strlen(argv[0]) >= sizeof ifr.ifr_name) {
    fprintf(stderr, "usage: io-net tap NAME -- program [args...]\n");
    return 2;
  }
  int fd = open("/dev/net/tun", O_RDWR);
  if (fd < 0) die("/dev/net/tun");
  memset(&ifr, 0, sizeof ifr);
  strcpy(ifr.ifr_name, argv[0]);
  ifr.ifr_flags = IFF_TAP | IFF_NO_PI | IFF_VNET_HDR;
  if (ioctl(fd, TUNSETIFF, &ifr)) die("opening the network's device");
  if (fd != 3) {
    if (dup2(fd, 3) < 0) die("dup2");
    close(fd);
  }
  execvp(argv[2], argv + 2);
  die(argv[2]);
  return 127;
}

int main(int argc, char **argv) {
  if (argc >= 3 && !strcmp(argv[1], "enter")) return enter(argc - 2, argv + 2);
  if (argc >= 3 && !strcmp(argv[1], "tap")) return tap(argc - 2, argv + 2);
  if (argc == 5 && !strcmp(argv[1], "hold") && inet_pton(AF_INET, argv[4], &guest) != 1) {
    fprintf(stderr, "io-net: %s is no address\n", argv[4]);
    return 2;
  }
  if ((argc == 4 || argc == 5) && !strcmp(argv[1], "hold")) return hold(argv[2], argv[3]);
  fprintf(stderr, "usage: io-net hold GATEWAY DIR [GUEST] | io-net enter PID [admin] -- program [args...] | io-net tap NAME -- program [args...]\n");
  return 2;
}
