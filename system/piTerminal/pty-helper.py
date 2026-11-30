#!/usr/bin/env python3
# Terminal helper for the Terminal panel: runs a login bash in a real
# pseudo-terminal (so full-screen programs, colours, Ctrl-C, sudo prompts and
# so on all work) and relays it over plain pipes - stdin -> the shell,
# the shell -> stdout. File descriptor 3 carries window-size changes as
# "rows cols\n" lines. Uses only Python's standard library (no compiled
# Node add-on needed).
#   python3 pty-helper.py <cols> <rows>
import os, pty, sys, select, fcntl, termios, struct, signal

cols, rows = int(sys.argv[1]), int(sys.argv[2])
pid, fd = pty.fork()
if pid == 0:
    os.environ['TERM'] = 'xterm-256color'
    os.environ.pop('INVOCATION_ID', None)
    try:
        os.chdir(os.path.expanduser('~'))
    except OSError:
        pass
    os.execvp('bash', ['bash', '-l'])

def set_size(r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))

def write_all(target, data):
    while data:
        n = os.write(target, data)
        data = data[n:]

set_size(rows, cols)
ctl_buf = b''
inputs = [fd, 0, 3]
try:
    while True:
        ready, _, _ = select.select(inputs, [], [])
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break  # shell exited
            if not data:
                break
            write_all(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                break  # browser side went away
            write_all(fd, data)
        if 3 in ready:
            d = os.read(3, 1024)
            if not d:
                inputs.remove(3)
                continue
            ctl_buf += d
            while b'\n' in ctl_buf:
                line, ctl_buf = ctl_buf.split(b'\n', 1)
                try:
                    r, c = (int(x) for x in line.split())
                    set_size(r, c)  # the kernel sends the shell SIGWINCH itself
                except (ValueError, OSError):
                    pass
finally:
    try:
        os.kill(pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass
