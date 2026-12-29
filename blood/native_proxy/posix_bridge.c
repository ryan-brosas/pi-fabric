/* POSIX system-call boundary for the Blood native proxy.  Protocol decisions,
 * framing and policy belong to Blood, not this file. */
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif
#include <sys/types.h>
#include <sys/time.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>
#include <time.h>
#ifdef __APPLE__
#include <crt_externs.h>
#include <mach-o/dyld.h>
#else
extern char **environ;
#endif

static int copy_cstr(const uint8_t *p, size_t n, char *out, size_t cap) {
    if (n >= cap || (n && (!p || memchr(p, 0, n)))) return -1;
    if (n) memcpy(out, p, n);
    out[n] = 0;
    return 0;
}

int64_t pf_posix_argv0(uint8_t *out, size_t cap) {
#ifdef __APPLE__
    const char *arg = (*_NSGetArgv())[0];
    size_t n = strlen(arg);
    if (n > cap) return -1;
    memcpy(out, arg, n);
    return (int64_t)n;
#else
    int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    ssize_t n;
    do { n = read(fd, out, cap); } while (n < 0 && errno == EINTR);
    close(fd);
    if (n < 0) return -1;
    uint8_t *nul = memchr(out, 0, (size_t)n);
    return nul ? (int64_t)(nul - out) : -1;
#endif
}

int64_t pf_posix_executable(uint8_t *out, size_t cap) {
#ifdef __APPLE__
    char path[4096];
    uint32_t n = (uint32_t)sizeof(path);
    if (_NSGetExecutablePath(path, &n) != 0) return -1;
    char real[4096];
    const char *p = realpath(path, real) ? real : path;
    size_t len = strlen(p);
    if (len > cap) return -1;
    memcpy(out, p, len);
    return (int64_t)len;
#else
    ssize_t n = readlink("/proc/self/exe", (char *)out, cap);
    return n < 0 || (size_t)n == cap ? -1 : (int64_t)n;
#endif
}

int64_t pf_posix_cwd(uint8_t *out, size_t cap) {
    char *p = getcwd(NULL, 0);
    if (!p) return -1;
    size_t n = strlen(p);
    if (n > cap) { free(p); return -1; }
    memcpy(out, p, n);
    free(p);
    return (int64_t)n;
}

int pf_posix_is_stdio_tty(void) { return isatty(0) && isatty(1); }
uint32_t pf_posix_uid(void) { return (uint32_t)getuid(); }

int64_t pf_posix_env_at(uint64_t i, uint8_t *out, size_t cap) {
#ifdef __APPLE__
    char **env = *_NSGetEnviron();
#else
    char **env = environ;
#endif
    for (uint64_t j = 0; j < i; j++) if (!env[j]) return -1;
    if (!env[i]) return -1;
    size_t n = strlen(env[i]);
    if (n > cap) return (int64_t)n;
    memcpy(out, env[i], n);
    return (int64_t)n;
}

int pf_posix_unset(const uint8_t *name, size_t len) {
    char buf[512];
    return copy_cstr(name, len, buf, sizeof(buf)) < 0 ? -1 : unsetenv(buf);
}

/* argv is a sequence of NUL-terminated UTF-8 strings including argv[0]. */
int pf_posix_exec(const uint8_t *args, size_t len, const uint8_t *cwd, size_t cwd_len, int unset_dist) {
    if (!len || args[len - 1] != 0 || !args[0]) return -1;
    char *storage = malloc(len);
    if (!storage) return -1;
    memcpy(storage, args, len);
    size_t count = 0;
    for (size_t i = 0; i < len; i++) if (storage[i] == 0) count++;
    char **argv = calloc(count + 1, sizeof(*argv));
    if (!argv) { free(storage); return -1; }
    size_t at = 0;
    argv[at++] = storage;
    for (size_t i = 0; i + 1 < len; i++) if (!storage[i]) argv[at++] = storage + i + 1;
    if (cwd_len) {
        char path[4096];
        if (copy_cstr(cwd, cwd_len, path, sizeof(path)) == 0) (void)chdir(path);
    }
    if (unset_dist) (void)unsetenv("PI_FABRIC_DIST_DIR");
    execvp(argv[0], argv);
    free(argv);
    free(storage);
    return -1;
}

int64_t pf_posix_read(int fd, uint8_t *buf, size_t len) {
    ssize_t n;
    do { n = read(fd, buf, len); } while (n < 0 && errno == EINTR);
    return (int64_t)n;
}
int64_t pf_posix_read_full(int fd, uint8_t *buf, size_t len) {
    size_t n = 0;
    while (n < len) {
        ssize_t r = read(fd, buf + n, len - n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return n ? -1 : (int64_t)r;
        n += (size_t)r;
    }
    return (int64_t)n;
}
int pf_posix_write(int fd, const uint8_t *buf, size_t len) {
    size_t n = 0;
    while (n < len) {
        ssize_t r = write(fd, buf + n, len - n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        n += (size_t)r;
    }
    return 0;
}
int pf_posix_close(int fd) { return close(fd); }

int pf_posix_connect(const uint8_t *path, size_t len) {
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (copy_cstr(path, len, addr.sun_path, sizeof(addr.sun_path)) < 0) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}
int pf_posix_alive(uint32_t pid, const uint8_t *path, size_t len) {
    char p[4096];
    if (!pid || pid > INT32_MAX || copy_cstr(path, len, p, sizeof(p)) < 0) return 0;
    return (kill((pid_t)pid, 0) == 0 || errno == EPERM) && access(p, F_OK) == 0;
}

static struct termios original_termios;
static int saved_termios = 0;
static int sig_pipe[2] = {-1, -1};
static volatile sig_atomic_t sig_pipe_write = -1;
static void on_signal(int sig) {
    int saved_errno = errno;
    uint8_t c = sig == SIGWINCH ? 'W' : sig == SIGTERM ? 'T' : sig == SIGHUP ? 'H' : 'C';
    if (sig_pipe_write >= 0) (void)write((int)sig_pipe_write, &c, 1);
    errno = saved_errno;
}
int pf_posix_setup_signals(void) {
    if (sig_pipe[0] >= 0 || pipe(sig_pipe) < 0) return -1;
    for (int i = 0; i < 2; i++) {
        int flags = fcntl(sig_pipe[i], F_GETFL);
        int fdflags = fcntl(sig_pipe[i], F_GETFD);
        if (flags < 0 || fdflags < 0 || fcntl(sig_pipe[i], F_SETFL, flags | O_NONBLOCK) < 0 ||
            fcntl(sig_pipe[i], F_SETFD, fdflags | FD_CLOEXEC) < 0) {
            close(sig_pipe[0]); close(sig_pipe[1]); sig_pipe[0] = sig_pipe[1] = -1; return -1;
        }
    }
    sig_pipe_write = sig_pipe[1];
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESTART;
    const int signals[] = {SIGWINCH, SIGTERM, SIGHUP, SIGCONT, SIGPIPE};
    struct sigaction old[5];
    size_t installed = 0;
    for (; installed < 5; installed++) {
        if (installed == 4) sa.sa_handler = SIG_IGN;
        if (sigaction(signals[installed], &sa, &old[installed]) < 0) {
            int err = errno;
            while (installed) { installed--; (void)sigaction(signals[installed], &old[installed], NULL); }
            sig_pipe_write = -1;
            close(sig_pipe[0]); close(sig_pipe[1]); sig_pipe[0] = sig_pipe[1] = -1;
            errno = err;
            return -1;
        }
    }
    return 0;
}
void pf_posix_ignore_sigpipe(void) { signal(SIGPIPE, SIG_IGN); }
void pf_posix_raw(int enable) {
    if (!isatty(0)) return;
    if (enable) {
        if (!saved_termios) {
            if (tcgetattr(0, &original_termios) != 0) return;
            saved_termios = 1;
        }
        struct termios raw = original_termios;
        raw.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
        raw.c_oflag |= ONLCR;
        raw.c_cflag |= CS8;
        raw.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
        raw.c_cc[VMIN] = 1;
        raw.c_cc[VTIME] = 0;
        (void)tcsetattr(0, TCSANOW, &raw);
    } else if (saved_termios) (void)tcsetattr(0, TCSANOW, &original_termios);
}
uint32_t pf_posix_size(void) {
    struct winsize ws;
    if (ioctl(1, TIOCGWINSZ, &ws) == 0 && ws.ws_col && ws.ws_row)
        return ((uint32_t)ws.ws_col << 16) | ws.ws_row;
    if (ioctl(0, TIOCGWINSZ, &ws) == 0 && ws.ws_col && ws.ws_row)
        return ((uint32_t)ws.ws_col << 16) | ws.ws_row;
    return 0;
}
/* Bitmask: socket=1, stdin=2, signal pipe=4; all readiness includes HUP/ERR. */
int pf_posix_poll(int fd, int input_active) {
    struct pollfd fds[3] = {{fd, POLLIN, 0}, {input_active ? 0 : -1, POLLIN, 0}, {sig_pipe[0], POLLIN, 0}};
    int n;
    do { n = poll(fds, 3, -1); } while (n < 0 && errno == EINTR);
    if (n < 0) return -1;
    int flags = 0;
    for (int i = 0; i < 3; i++) if (fds[i].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) flags |= 1 << i;
    return flags;
}
int64_t pf_posix_signals(uint8_t *out, size_t len) { return pf_posix_read(sig_pipe[0], out, len); }
int pf_posix_suspend(void) { signal(SIGINT, SIG_IGN); return kill(0, SIGTSTP); }
void pf_posix_resume(void) { signal(SIGINT, SIG_DFL); }

/* Run an already-tokenized editor; return an unlinked, readable prompt fd.
 * Framing, command splitting and status mapping are the caller's job. */
int pf_posix_editor(const uint8_t *args, size_t args_len, const uint8_t *cwd, size_t cwd_len,
                    const uint8_t *content, size_t content_len) {
    if (!args_len || args[args_len - 1] || !args[0]) return -1;
    char *storage = malloc(args_len);
    if (!storage) return -1;
    memcpy(storage, args, args_len);
    size_t count = 0;
    for (size_t i = 0; i < args_len; i++) if (!storage[i]) count++;
    if (count > SIZE_MAX - 2) { free(storage); return -1; }
    char **argv = calloc(count + 2, sizeof(*argv));
    if (!argv) { free(storage); return -1; }
    size_t j = 0;
    argv[j++] = storage;
    for (size_t i = 0; i + 1 < args_len; i++) if (!storage[i]) argv[j++] = storage + i + 1;
    char dir[4096];
    const char *tmp = getenv("TMPDIR");
    if (!tmp || !*tmp) tmp = "/tmp";
    int n = snprintf(dir, sizeof(dir), "%s/pi-fabric-edit-XXXXXX", tmp);
    if (n < 0 || (size_t)n >= sizeof(dir) || !mkdtemp(dir)) { free(argv); free(storage); return -1; }
    char file[4096];
    n = snprintf(file, sizeof(file), "%s/prompt.md", dir);
    if (n < 0 || (size_t)n >= sizeof(file)) { rmdir(dir); free(argv); free(storage); return -1; }
    int fd = open(file, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0 || pf_posix_write(fd, content, content_len) < 0) {
        if (fd >= 0) close(fd);
        unlink(file); rmdir(dir); free(argv); free(storage); return -1;
    }
    close(fd);
    argv[count] = file;
    int status_pipe[2];
    if (pipe(status_pipe) < 0) { unlink(file); rmdir(dir); free(argv); free(storage); return -1; }
    if (fcntl(status_pipe[1], F_SETFD, FD_CLOEXEC) < 0) {
        close(status_pipe[0]); close(status_pipe[1]);
        unlink(file); rmdir(dir); free(argv); free(storage); return -1;
    }
    pid_t child = fork();
    if (child == 0) {
        close(status_pipe[0]);
        if (cwd_len) {
            char path[4096];
            if (copy_cstr(cwd, cwd_len, path, sizeof(path)) < 0 || chdir(path) < 0) goto editor_fail;
        }
        signal(SIGPIPE, SIG_DFL);
        execvp(argv[0], argv);
editor_fail:
        { int err = errno; (void)write(status_pipe[1], &err, sizeof(err)); }
        _exit(127);
    }
    close(status_pipe[1]);
    int launch_error = 0;
    ssize_t nr = -1;
    if (child >= 0) do { nr = read(status_pipe[0], &launch_error, sizeof(launch_error)); } while (nr < 0 && errno == EINTR);
    close(status_pipe[0]);
    int status = 0;
    if (child < 0) status = -1;
    else while (waitpid(child, &status, 0) < 0) { if (errno != EINTR) { status = -1; break; } }
    free(argv); free(storage);
    if (nr != 0 || status == -1 || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        unlink(file); rmdir(dir);
        if (nr != 0 || status == -1) return -1;
        return WIFEXITED(status) ? -1000 - WEXITSTATUS(status) : -2;
    }
    fd = open(file, O_RDONLY | O_CLOEXEC);
    unlink(file); rmdir(dir);
    return fd;
}
int64_t pf_posix_file_size(int fd) {
    struct stat st;
    return fstat(fd, &st) == 0 && st.st_size >= 0 ? (int64_t)st.st_size : -1;
}

/* The worker is single threaded when it forks. Each request runs in a separate
 * Blood process, with record-locked output frames and a signal for cancellation. */
static int frame_lock = -1;
static volatile sig_atomic_t job_cancelled = 0;
static volatile sig_atomic_t job_pids[16];
static int job_wake_read = -1;
static volatile sig_atomic_t job_wake_write = -1;
static void wake_job(void) {
    uint8_t byte = 1;
    if (job_wake_write >= 0) (void)write((int)job_wake_write, &byte, 1);
}
static void on_job_child(int sig) {
    (void)sig;
    int saved_errno = errno;
    wake_job();
    errno = saved_errno;
}
static void on_job_cancel(int sig) {
    (void)sig;
    int saved_errno = errno;
    job_cancelled = 1;
    wake_job();
    for (size_t i = 0; i < 16; i++) {
        sig_atomic_t pid = job_pids[i];
        if (pid > 0) { (void)kill(-(pid_t)pid, SIGKILL); (void)kill((pid_t)pid, SIGKILL); }
    }
    errno = saved_errno;
}
static void register_job_pid(pid_t pid) {
    for (size_t i = 0; i < 16; i++) {
        if (!job_pids[i]) { job_pids[i] = (sig_atomic_t)pid; break; }
    }
    if (job_cancelled) { (void)kill(-pid, SIGKILL); (void)kill(pid, SIGKILL); }
}
static void unregister_job_pid(pid_t pid) {
    for (size_t i = 0; i < 16; i++) if (job_pids[i] == (sig_atomic_t)pid) job_pids[i] = 0;
}
static int worker_sigchld_pipe[2] = {-1, -1};
static volatile sig_atomic_t worker_sigchld_write = -1;
static void on_worker_child(int sig) {
    (void)sig;
    int saved = errno;
    const uint8_t byte = 1;
    if (worker_sigchld_write >= 0) (void)write((int)worker_sigchld_write, &byte, 1);
    errno = saved;
}
int pf_posix_worker_init(void) {
    if (worker_sigchld_pipe[0] >= 0 || pipe(worker_sigchld_pipe) < 0) return -1;
    for (int i = 0; i < 2; i++) {
        int flags = fcntl(worker_sigchld_pipe[i], F_GETFL);
        int fdflags = fcntl(worker_sigchld_pipe[i], F_GETFD);
        if (flags < 0 || fdflags < 0 || fcntl(worker_sigchld_pipe[i], F_SETFL, flags | O_NONBLOCK) < 0 ||
            fcntl(worker_sigchld_pipe[i], F_SETFD, fdflags | FD_CLOEXEC) < 0) {
            close(worker_sigchld_pipe[0]); close(worker_sigchld_pipe[1]);
            worker_sigchld_pipe[0] = worker_sigchld_pipe[1] = -1; return -1;
        }
    }
    worker_sigchld_write = worker_sigchld_pipe[1];
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_worker_child;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_NOCLDSTOP;
    struct sigaction old_chld;
    int installed = 0;
    if (sigaction(SIGCHLD, &sa, &old_chld) < 0) goto worker_fail;
    installed = 1;
    char name[] = "/tmp/pi-fabric-pfx-XXXXXX";
    frame_lock = mkstemp(name);
    if (frame_lock < 0) goto worker_fail;
    (void)unlink(name);
    if (fcntl(frame_lock, F_SETFD, FD_CLOEXEC) < 0) goto worker_fail;
    (void)chdir("/");
    signal(SIGPIPE, SIG_IGN);
    return 0;
worker_fail:;
    int err = errno;
    if (installed) (void)sigaction(SIGCHLD, &old_chld, NULL);
    worker_sigchld_write = -1;
    if (frame_lock >= 0) { close(frame_lock); frame_lock = -1; }
    close(worker_sigchld_pipe[0]); close(worker_sigchld_pipe[1]);
    worker_sigchld_pipe[0] = worker_sigchld_pipe[1] = -1;
    errno = err;
    return -1;
}
int pf_posix_worker_wait_readable(void) {
    struct pollfd fds[2] = {{0, POLLIN, 0}, {worker_sigchld_pipe[0], POLLIN, 0}};
    int n;
    do { n = poll(fds, 2, -1); } while (n < 0 && errno == EINTR);
    if (n < 0) return -1;
    if (fds[1].revents & POLLIN) {
        uint8_t buf[128];
        while (read(worker_sigchld_pipe[0], buf, sizeof(buf)) > 0) {}
        return 0;
    }
    if (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
    return (fds[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) ? 1 : -1;
}
int pf_posix_frame(const uint8_t *data, size_t len) {
    struct flock l;
    memset(&l, 0, sizeof(l));
    l.l_type = F_WRLCK;
    l.l_whence = SEEK_SET;
    int rc;
    do { rc = fcntl(frame_lock, F_SETLKW, &l); } while (rc < 0 && errno == EINTR);
    if (rc < 0) return -1;
    rc = pf_posix_write(STDOUT_FILENO, data, len);
    l.l_type = F_UNLCK;
    (void)fcntl(frame_lock, F_SETLK, &l);
    return rc;
}
int pf_posix_worker_fork(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_job_cancel;
    sigemptyset(&sa.sa_mask);
    struct sigaction old_usr1;
    if (sigaction(SIGUSR1, &sa, &old_usr1) < 0) return -1;
    job_cancelled = 0;
    pid_t pid = fork();
    if (pid != 0) {
        int err = errno;
        (void)sigaction(SIGUSR1, &old_usr1, NULL);
        errno = err;
    }
    if (pid == 0) {
        signal(SIGCHLD, SIG_DFL);
        worker_sigchld_write = -1;
        close(worker_sigchld_pipe[0]); close(worker_sigchld_pipe[1]);
        worker_sigchld_pipe[0] = worker_sigchld_pipe[1] = -1;
        int wake[2];
        if (pipe(wake) == 0) {
            int ok = 1;
            for (int i = 0; i < 2; i++) {
                int flags = fcntl(wake[i], F_GETFL);
                int fdflags = fcntl(wake[i], F_GETFD);
                if (flags < 0 || fdflags < 0 || fcntl(wake[i], F_SETFL, flags | O_NONBLOCK) < 0 ||
                    fcntl(wake[i], F_SETFD, fdflags | FD_CLOEXEC) < 0) ok = 0;
            }
            if (ok) { job_wake_read = wake[0]; job_wake_write = wake[1]; }
            else { close(wake[0]); close(wake[1]); _exit(127); }
        } else _exit(127);
        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = on_job_child;
        sigemptyset(&sa.sa_mask);
        sa.sa_flags = SA_NOCLDSTOP;
        if (sigaction(SIGCHLD, &sa, NULL) < 0) _exit(127);
    }
    return (int)pid;
}
void pf_posix_child_exit(int code) { _exit(code); }
void pf_posix_worker_cancel(int pid) { if (pid > 0) (void)kill((pid_t)pid, SIGUSR1); }
void pf_posix_worker_force(int pid) { if (pid > 0) (void)kill((pid_t)pid, SIGKILL); }
int pf_posix_cancelled(void) { return job_cancelled != 0; }
int pf_posix_worker_reap(int pid, int blocking) {
    int status;
    pid_t n;
    do { n = waitpid((pid_t)pid, &status, blocking ? 0 : WNOHANG); } while (n < 0 && errno == EINTR);
    return n == 0 ? 0 : 1;
}
uint64_t pf_posix_now_ms(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) return 0;
    return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}
int pf_posix_job_poll(int fd, int ms) {
    struct pollfd fds[2] = {{fd, POLLIN, 0}, {job_wake_read, POLLIN, 0}};
    int n = poll(fds, 2, ms);
    if (n < 0 && errno == EINTR) return 0;
    if (n < 0) return -1;
    if (fds[1].revents & POLLIN) {
        uint8_t buf[64];
        while (read(job_wake_read, buf, sizeof(buf)) > 0) {}
    }
    return n > 0 && (fds[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) ? 1 : 0;
}
void pf_posix_kill_tree(int pid) {
    if (pid <= 0) return;
    (void)kill(-(pid_t)pid, SIGKILL);
    (void)kill((pid_t)pid, SIGKILL);
}
/* -1 means still running. */
int pf_posix_wait_child(int pid) {
    siginfo_t info;
    memset(&info, 0, sizeof(info));
    if (waitid(P_PID, (id_t)pid, &info, WEXITED | WNOHANG | WNOWAIT) < 0) return errno == EINTR ? -1 : -2;
    if (!info.si_pid) return -1;
    unregister_job_pid((pid_t)pid);
    int status;
    pid_t n;
    do { n = waitpid((pid_t)pid, &status, 0); } while (n < 0 && errno == EINTR);
    if (n < 0) return -2;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}
int pf_posix_pipe(int *rd, int *wr) {
    int fds[2];
    if (pipe(fds) < 0) return -1;
    if (fcntl(fds[0], F_SETFD, FD_CLOEXEC) < 0 || fcntl(fds[1], F_SETFD, FD_CLOEXEC) < 0) {
        close(fds[0]); close(fds[1]); return -1;
    }
    *rd = fds[0]; *wr = fds[1];
    return 0;
}
static int executable_file(const char *p) {
    struct stat st;
    return stat(p, &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & 0111);
}
int64_t pf_posix_resolve(const uint8_t *program, size_t pn, const uint8_t *cwd, size_t cn,
                         const uint8_t *path, size_t pathn, uint8_t *out, size_t cap) {
    char bin[4096], dir[4096], search[131072], candidate[8192];
    if (!pn || copy_cstr(program, pn, bin, sizeof(bin)) < 0 || copy_cstr(cwd, cn, dir, sizeof(dir)) < 0 ||
        copy_cstr(path, pathn, search, sizeof(search)) < 0) return -1;
    if (strchr(bin, '/')) {
        int n = bin[0] == '/' ? snprintf(candidate, sizeof(candidate), "%s", bin)
                              : snprintf(candidate, sizeof(candidate), "%s/%s", dir, bin);
        if (n < 0 || (size_t)n >= sizeof(candidate) || !executable_file(candidate)) return -1;
        if ((size_t)n > cap) return -1;
        memcpy(out, candidate, (size_t)n);
        return n;
    }
    char *part = search;
    for (;;) {
        char *end = strchr(part, ':');
        if (end) *end = 0;
        if (*part) {
            int n = part[0] == '/' ? snprintf(candidate, sizeof(candidate), "%s/%s", part, bin)
                                   : snprintf(candidate, sizeof(candidate), "%s/%s/%s", dir, part, bin);
            if (n >= 0 && (size_t)n < sizeof(candidate) && executable_file(candidate)) {
                if ((size_t)n > cap) return -1;
                memcpy(out, candidate, (size_t)n);
                return n;
            }
        }
        if (!end) break;
        part = end + 1;
    }
    return -1;
}
int pf_posix_is_dir(const uint8_t *path, size_t len) {
    char name[4096];
    struct stat st;
    return copy_cstr(path, len, name, sizeof(name)) == 0 && stat(name, &st) == 0 && S_ISDIR(st.st_mode);
}
int64_t pf_posix_real_dir(const uint8_t *path, size_t len, uint8_t *out, size_t cap) {
    char name[4096], real[4096];
    if (copy_cstr(path, len, name, sizeof(name)) < 0) return -1;
    struct stat st;
    if (stat(name, &st) < 0 || !S_ISDIR(st.st_mode) || !realpath(name, real)) return -1;
    size_t n = strlen(real);
    if (n > cap) return -1;
    memcpy(out, real, n);
    return (int64_t)n;
}
/* NUL-separated argv, set entries (NAME=VALUE) and unset names. The executable
 * has already been resolved by the caller. */
int pf_posix_spawn(const uint8_t *args, size_t an, const uint8_t *cwd, size_t cn,
                   const uint8_t *sets, size_t sn, const uint8_t *unsets, size_t un,
                   int input, int output, int error) {
    if (!an || args[an - 1] || !args[0] || (sn && sets[sn - 1]) || (un && unsets[un - 1])) return -1;
    char dir[4096];
    if (copy_cstr(cwd, cn, dir, sizeof(dir)) < 0) return -1;
    if (sn > SIZE_MAX - an || un > SIZE_MAX - an - sn) return -1;
    char *buf = malloc(an + sn + un);
    if (!buf) return -1;
    memcpy(buf, args, an);
    if (sn) memcpy(buf + an, sets, sn);
    if (un) memcpy(buf + an + sn, unsets, un);
    size_t count = 0;
    for (size_t i = 0; i < an; i++) if (!buf[i]) count++;
    char **argv = calloc(count + 1, sizeof(*argv));
    if (!argv) { free(buf); return -1; }
    size_t at = 0;
    argv[at++] = buf;
    for (size_t i = 0; i + 1 < an; i++) if (!buf[i]) argv[at++] = buf + i + 1;
    int status_pipe[2];
    if (pipe(status_pipe) < 0) { free(argv); free(buf); return -1; }
    if (fcntl(status_pipe[1], F_SETFD, FD_CLOEXEC) < 0) {
        close(status_pipe[0]); close(status_pipe[1]); free(argv); free(buf); return -1;
    }
    pid_t p = fork();
    if (p == 0) {
        close(status_pipe[0]);
        (void)setpgid(0, 0);
        signal(SIGPIPE, SIG_DFL);
        signal(SIGUSR1, SIG_DFL);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull < 0 || chdir(dir) < 0 || dup2(input < 0 ? devnull : input, 0) < 0 ||
            dup2(output < 0 ? devnull : output, 1) < 0 || dup2(error < 0 ? devnull : error, 2) < 0) goto child_fail;
        if (devnull > 2) close(devnull);
        for (size_t i = 0; i < un;) {
            char *key = buf + an + sn + i;
            i += strlen(key) + 1;
            (void)unsetenv(key);
        }
        for (size_t i = 0; i < sn;) {
            char *entry = buf + an + i;
            i += strlen(entry) + 1;
            char *eq = strchr(entry, '=');
            if (!eq) goto child_fail;
            *eq = 0;
            if (setenv(entry, eq + 1, 1) < 0) goto child_fail;
        }
        execv(argv[0], argv);
child_fail:
        { int err = errno; (void)write(status_pipe[1], &err, sizeof(err)); }
        _exit(127);
    }
    close(status_pipe[1]);
    free(argv); free(buf);
    if (p < 0) { close(status_pipe[0]); return -1; }
    (void)setpgid(p, p);
    register_job_pid(p);
    int err;
    ssize_t n;
    do { n = read(status_pipe[0], &err, sizeof(err)); } while (n < 0 && errno == EINTR);
    close(status_pipe[0]);
    if (n != 0) { unregister_job_pid(p); int s; (void)waitpid(p, &s, 0); return -1; }
    return (int)p;
}

int pf_posix_is_macos(void) {
#ifdef __APPLE__
    return 1;
#else
    return 0;
#endif
}
int pf_posix_socket_timeout(int fd, int enabled) {
    struct timeval timeout = {enabled ? 5 : 0, 0};
    return setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
}
int pf_posix_mkdir_private(const uint8_t *path, size_t len) {
    char buf[4096];
    if (copy_cstr(path, len, buf, sizeof(buf)) < 0 || !*buf) return -1;
    for (char *p = buf + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        if (mkdir(buf, 0700) < 0 && errno != EEXIST) return -1;
        *p = '/';
    }
    if (mkdir(buf, 0700) < 0 && errno != EEXIST) return -1;
    struct stat st;
    return stat(buf, &st) == 0 && S_ISDIR(st.st_mode) ? 0 : -1;
}
void pf_posix_stale_lock(const uint8_t *path, size_t len, uint64_t age_seconds) {
    char name[4096];
    struct stat st;
    if (copy_cstr(path, len, name, sizeof(name)) < 0 || stat(name, &st) < 0) return;
    time_t now = time(NULL);
    if (now != (time_t)-1 && now > st.st_mtime && (uint64_t)(now - st.st_mtime) > age_seconds) (void)unlink(name);
}
int pf_posix_lock(const uint8_t *path, size_t len) {
    char name[4096];
    if (copy_cstr(path, len, name, sizeof(name)) < 0) return -1;
    int fd = open(name, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) return -1;
    char buf[64];
    int n = snprintf(buf, sizeof(buf), "pid=%ld\n", (long)getpid());
    if (n > 0) (void)pf_posix_write(fd, (const uint8_t *)buf, (size_t)n);
    close(fd);
    return 0;
}
int pf_posix_unlink(const uint8_t *path, size_t len) {
    char name[4096];
    return copy_cstr(path, len, name, sizeof(name)) < 0 ? -1 : unlink(name);
}
/* Spawn a detached, already-tokenized host. Success means exec succeeded. */
int pf_posix_spawn_host(const uint8_t *args, size_t len, const uint8_t *log, size_t log_len) {
    if (!len || args[len - 1] || !args[0]) return -1;
    char logfile[4096];
    if (copy_cstr(log, log_len, logfile, sizeof(logfile)) < 0) return -1;
    char *buf = malloc(len);
    if (!buf) return -1;
    memcpy(buf, args, len);
    size_t count = 0;
    for (size_t i = 0; i < len; i++) if (!buf[i]) count++;
    char **argv = calloc(count + 1, sizeof(*argv));
    if (!argv) { free(buf); return -1; }
    size_t at = 0;
    argv[at++] = buf;
    for (size_t i = 0; i + 1 < len; i++) if (!buf[i]) argv[at++] = buf + i + 1;
    int status_pipe[2];
    if (pipe(status_pipe) < 0) { free(argv); free(buf); return -1; }
    if (fcntl(status_pipe[1], F_SETFD, FD_CLOEXEC) < 0) {
        close(status_pipe[0]); close(status_pipe[1]); free(argv); free(buf); return -1;
    }
    pid_t p = fork();
    if (p == 0) {
        close(status_pipe[0]);
        int null = open("/dev/null", O_RDONLY);
        int out = open(logfile, O_WRONLY | O_CREAT | O_APPEND, 0600);
        if (null < 0 || out < 0 || setsid() < 0 || dup2(null, 0) < 0 || dup2(out, 1) < 0 || dup2(out, 2) < 0 ||
            setenv("FORCE_COLOR", "3", 1) < 0) goto host_fail;
        if (null > 2) close(null);
        if (out > 2) close(out);
        execvp(argv[0], argv);
host_fail:
        { int err = errno; (void)write(status_pipe[1], &err, sizeof(err)); }
        _exit(127);
    }
    close(status_pipe[1]);
    free(argv); free(buf);
    if (p < 0) { close(status_pipe[0]); return -1; }
    int err;
    ssize_t n;
    do { n = read(status_pipe[0], &err, sizeof(err)); } while (n < 0 && errno == EINTR);
    close(status_pipe[0]);
    if (n != 0) { int status; (void)waitpid(p, &status, 0); return -1; }
    return (int)p;
}
