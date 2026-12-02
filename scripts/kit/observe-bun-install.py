"""Temporary Linux observer for the foreground Bun install in a CI shell."""

from collections import Counter, deque
import json
import math
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import time

SAMPLES = (0.25, 1, 3, 10, 25, 50, 90, 150, 210, 260)
PROCESS_NAMES = {'bun', 'bash', 'sh', 'node', 'npm', 'git', 'lefthook'}
TCP_STATES = {'ESTAB', 'SYN-SENT', 'SYN-RECV', 'FIN-WAIT-1', 'FIN-WAIT-2',
              'TIME-WAIT', 'CLOSE-WAIT', 'LAST-ACK', 'CLOSING', 'CLOSED'}
PROC = Path('/proc')
OBSERVER = os.getpid()


def emit(shell_fds, event, **fields):
    line = ('[bun-install-probe] ' + json.dumps(
        {'event': event, **fields}, separators=(',', ':')
    ) + '\n').encode('ascii')
    if len(line) > select.PIPE_BUF:
        return False
    # Never hold the step pipe while sampling. A full or gone pipe drops this line.
    try:
        fd = os.open('1', os.O_WRONLY | os.O_NONBLOCK, dir_fd=shell_fds)
        try:
            if stat.S_ISFIFO(os.fstat(fd).st_mode):
                os.write(fd, line)
        finally:
            os.close(fd)
    except OSError:
        pass
    return True


def read(path):
    try:
        return path.read_text().strip()
    except (OSError, UnicodeError):
        return ''


def children(task):
    return [int(pid) for pid in read(task / 'children').split() if pid.isdecimal()]


def stat_fields(path):
    _, sep, fields = read(path).rpartition(') ')
    return fields.split() if sep else []


def bun_tree(shell):
    root = PROC / str(shell)
    candidates = [shell] if read(root / 'comm') == 'bun' else children(root / 'task' / str(shell))
    pending = deque(pid for pid in candidates if read(PROC / str(pid) / 'comm') == 'bun')
    result = {}
    while pending and len(result) < 32:
        pid = pending.popleft()
        if pid == OBSERVER or pid in result:
            continue
        base = PROC / str(pid)
        name = read(base / 'comm')
        if not name:
            continue
        try:
            threads = sorted((base / 'task').iterdir())[:128]
        except OSError:
            continue
        waits = Counter()
        for task in threads:
            fields = stat_fields(task / 'stat')
            if fields and fields[0] in 'RSDTtXZPIWK':
                wchan = read(task / 'wchan')
                if not re.fullmatch(r'[A-Za-z0-9_]{1,80}', wchan):
                    wchan = '?'
                waits[f'{fields[0]}:{wchan}'] += 1
            pending.extend(children(task))
        io = {key: int(value) for key, value in re.findall(
            r'^(rchar|wchar|read_bytes|write_bytes): (\d+)$', read(base / 'io'), re.M
        )}
        fields = stat_fields(base / 'stat')
        cpu = sum(map(int, fields[11:13])) if len(fields) >= 13 else None
        result[pid] = {'pid': pid, 'comm': name if name in PROCESS_NAMES else 'other',
                       'wait': dict(waits), 'io': io, 'cpu_ticks': cpu}
    return result


def tcp_summary(pids):
    try:
        raw = subprocess.check_output(['/usr/bin/ss', '-HtinpeO'], stderr=subprocess.DEVNULL,
                                      text=True, timeout=0.25)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None
    sockets = []
    for row in raw.splitlines():
        first = row.split(None, 3)
        if len(first) < 4 or first[0] not in TCP_STATES or not all(n.isdecimal() for n in first[1:3]):
            continue
        owners = sorted(pids.intersection(int(pid) for pid in re.findall(r'\bpid=(\d+),', row)))
        if not owners:
            continue
        inode = re.search(r'\bino:(\d+)', row)
        counters = dict(re.findall(r'\b(bytes_acked|bytes_received|bytes_sent|retrans):([\d/]+)', row))
        sockets.append({'owners': owners, 'id': int(inode[1]) if inode else None, 'state': first[0],
                        'recvq': int(first[1]), 'sendq': int(first[2]), **counters})
    sockets.sort(key=lambda sock: sock['id'] or 0)
    return {'total': len(sockets), 'sockets': sockets[:32]}


def sample(shell, shell_fds, started):
    processes = bun_tree(shell)
    pids = set(processes)
    locks = read(PROC / 'locks')
    waiters = sorted(pids.intersection(int(pid) for pid in re.findall(
        r'^\d+:\s+->\s+\S+\s+\S+\s+\S+\s+(\d+)\s', locks, re.M
    )))
    seconds = round(time.monotonic() - started, 3)
    tcp = tcp_summary(pids) if pids else None
    rows = list(processes.values())
    if not emit(shell_fds, 'sample', seconds=seconds, processes=rows, lock_waiters=waiters, tcp=tcp):
        if tcp is not None:
            tcp['sockets'] = tcp['sockets'][:4]
        if not emit(shell_fds, 'sample', seconds=seconds, processes=rows[:4],
                    lock_waiters=waiters, tcp=tcp, truncated=True):
            emit(shell_fds, 'sample-too-large', seconds=seconds, process_count=len(rows),
                 tcp_count=tcp['total'] if tcp is not None else None)


def main():
    shell = int(sys.argv[1])
    if shell != os.getppid():
        return
    fd = os.pidfd_open(shell)
    try:
        shell_fds = os.open(PROC / str(shell) / 'fd', os.O_RDONLY | os.O_DIRECTORY)
        try:
            poll = select.poll()
            poll.register(fd, select.POLLIN)
            started = time.monotonic()
            emit(shell_fds, 'start')
            for offset in SAMPLES:
                delay = max(0, math.ceil((started + offset - time.monotonic()) * 1000))
                if poll.poll(delay):
                    return
                sample(shell, shell_fds, started)
        except Exception:
            emit(shell_fds, 'observer-unavailable')
        finally:
            os.close(shell_fds)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Setup is best-effort; do not write to the step's inherited descriptors.
        pass
