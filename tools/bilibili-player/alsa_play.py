#!/usr/bin/env python3
"""
通过 Python 和 ctypes 直接使用 libasound.so.2 播放。车机已带 libasound 和 mgu-python（Python 3.12）。
alsa_play.py play <设备> <采样率> [缓冲微秒] [声道数] 从标准输入读取单声道或立体声 S16LE 并播放。
alsa_play.py mix <通道> [采样率] 将立体声 S16LE 混入 SmartX 音乐流，例如 CarPlay。
alsa_play.py rings 以 JSON 输出 SmartX 和 AVB 环形缓冲区。
标准错误使用与 aplay 一致的格式，例如 underrun!!!，由 engine.js 统计。
"""
import array
import ctypes
import ctypes.util
import json
import mmap
import operator
import os
import re
import select
import signal
import subprocess
import struct
import sys
import time
import warnings

try:
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        import audioop          # Python 3.12 及以下提供 audioop，分块用 C 计算可减少约五分之四的混音计算时间。
except ImportError:
    audioop = None

SND_PCM_STREAM_PLAYBACK = 0
SND_PCM_FORMAT_S16_LE = 2
SND_PCM_ACCESS_RW_INTERLEAVED = 3
EPIPE = 32
ESTRPIPE = 86
SND_PCM_STATE_PREPARED = 2
NATIVE_PORT = 'plug:smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL'
NATIVE_CHANNELS = 8
NATIVE_LEFT = 2
NATIVE_RIGHT = 3


def load_alsa():
    lib, last = None, None
    for n in ['libasound.so.2', 'libasound.so', '/usr/lib/libasound.so.2', '/lib/libasound.so.2']:
        try:
            lib = ctypes.CDLL(n)
            break
        except OSError as e:
            last = e
    if lib is None:
        # find_library 会调用 ldconfig 或 gcc，车机 BusyBox 上可能耗时较长或没有这些命令，留作最后尝试。
        try:
            n = ctypes.util.find_library('asound')
            lib = ctypes.CDLL(n) if n else None
        except Exception as e:
            last = e
    if lib is None:
        raise OSError('libasound nicht ladbar: %s' % last)
    lib.snd_strerror.restype = ctypes.c_char_p
    lib.snd_strerror.argtypes = [ctypes.c_int]
    lib.snd_pcm_open.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
    lib.snd_pcm_set_params.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint,
                                       ctypes.c_int, ctypes.c_uint]
    lib.snd_pcm_writei.restype = ctypes.c_long
    lib.snd_pcm_writei.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong]
    lib.snd_pcm_recover.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
    lib.snd_pcm_close.argtypes = [ctypes.c_void_p]
    lib.snd_pcm_delay.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_long)]
    lib.snd_pcm_state.argtypes = [ctypes.c_void_p]
    lib.snd_pcm_start.argtypes = [ctypes.c_void_p]
    lib.snd_pcm_get_params.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong)]
    return lib


def err(lib, code):
    try:
        return '%d %s' % (code, lib.snd_strerror(code).decode('utf-8', 'replace'))
    except Exception:
        return str(code)


def smartx_lock(dev):
    """
    SmartX 打开时在 /run/smartx 建立锁文件。若归 root 所有，BMW 音频进程无法访问，CarPlay 等可能持续静音至重启。
    先创建锁文件，沿用 /run/smartx 的所有者 ent_alsaroutingadapters（ls 可能缩写为 ent_alsa）和 mgu_alsa 组，权限 0660。
    """
    i = dev.find('smartx:')
    if i < 0 or not os.path.isdir('/run/smartx'):
        return
    lock = '/run/smartx/smartx_%s_p.lock' % dev[i + 7:]
    try:
        if not os.path.exists(lock):
            os.close(os.open(lock, os.O_CREAT | os.O_WRONLY, 0o660))
        own = os.stat('/run/smartx')
        st = os.stat(lock)
        if st.st_uid != own.st_uid or st.st_gid != own.st_gid:
            os.chown(lock, own.st_uid, own.st_gid)
        os.chmod(lock, 0o660)
    except Exception as e:
        sys.stderr.write('alsa_play: lock %s: %s\n' % (lock, e))
        sys.stderr.flush()


def open_pcm(lib, dev, rate, latency_us, channels=2):
    h = ctypes.c_void_p()
    r = lib.snd_pcm_open(ctypes.byref(h), dev.encode(), SND_PCM_STREAM_PLAYBACK, 0)
    if r < 0:
        return None, 'open: ' + err(lib, r)
    r = lib.snd_pcm_set_params(h, SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED, int(channels), int(rate), 1, int(latency_us))
    if r < 0:
        lib.snd_pcm_close(h)
        return None, 'set_params: ' + err(lib, r)
    return h, None


def map_native_frames(data, frames, channels=2):
    """Map stereo S16LE into BMW ID8's 8-channel dynamic media port.

    The SmartX port accepts 8 interleaved channels but plays only channel pairs
    2 and 3 (zero based).  The source is stereo S16LE, so channels 2/3 receive
    its left/right samples and all other channels stay silent.
    """
    if channels != 2:
        raise ValueError('native media port needs stereo input')
    if len(data) < frames * 4:
        raise ValueError('short stereo frame buffer')
    out = bytearray(frames * 2 * NATIVE_CHANNELS)
    if frames:
        out[NATIVE_LEFT * 2::NATIVE_CHANNELS * 2] = data[0:frames * 4:4]
        out[NATIVE_LEFT * 2 + 1::NATIVE_CHANNELS * 2] = data[1:frames * 4:4]
        out[NATIVE_RIGHT * 2::NATIVE_CHANNELS * 2] = data[2:frames * 4:4]
        out[NATIVE_RIGHT * 2 + 1::NATIVE_CHANNELS * 2] = data[3:frames * 4:4]
    return bytes(out)


def start_native_focus():
    """Ask mediaapp's DynamicMediaPlayer for focus.

    Returns (helper, None) when the SmartX port may be opened, else
    (None, reason).  reason 'unavailable' means another source (normally
    CarPlay) still holds the speakers; the caller retries.  Any other reason
    is a startup error.
    """
    node = os.environ.get('BILIPLAY_NODE') or '/usr/bin/node'
    script = os.environ.get('BILIPLAY_FOCUS_SCRIPT') or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), 'native_focus.js')
    try:
        proc = subprocess.Popen([node, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=None, universal_newlines=True, bufsize=1)
    except OSError as e:
        sys.stderr.write('alsa_play: native focus start: %s\n' % e)
        sys.stderr.flush()
        return None, 'fatal'
    deadline = time.monotonic() + 22.0
    try:
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                # Drain everything printed before it exited.  The helper may
                # have emitted 'unavailable' and closed immediately after.
                failure = 'unavailable' if proc.returncode == 3 else 'fatal'
                rest = ''
                try:
                    rest = proc.stdout.read() if proc.stdout else ''
                except Exception:
                    pass
                for line in rest.splitlines(True):
                    if line:
                        sys.stderr.write('alsa_play: native focus: %s' % line)
                    try:
                        msg = json.loads(line)
                    except Exception:
                        continue
                    if msg.get('event') == 'unavailable':
                        failure = 'unavailable'
                    elif msg.get('event') == 'error':
                        failure = 'fatal'
                sys.stderr.write('alsa_play: native focus exited %s\n' % proc.returncode)
                sys.stderr.flush()
                stop_native_focus(proc)
                return None, failure
            ready = select.select([proc.stdout], [], [], 0.25)[0]
            if not ready:
                continue
            line = proc.stdout.readline()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                sys.stderr.write('alsa_play: native focus: %s' % line)
                sys.stderr.flush()
                continue
            event = msg.get('event')
            if event == 'ready':
                sys.stderr.write('alsa_play: native focus ready (%s, %s)\n' %
                                 (msg.get('status'), msg.get('connection')))
                sys.stderr.flush()
                return proc, None
            if event == 'unavailable':
                sys.stderr.write('alsa_play: native focus unavailable: %s (%s, %s)\n' %
                                 (msg.get('error'), msg.get('status'), msg.get('connection')))
                sys.stderr.flush()
                stop_native_focus(proc)
                return None, 'unavailable'
            if event == 'error':
                sys.stderr.write('alsa_play: native focus error: %s\n' % msg.get('error'))
                sys.stderr.flush()
                stop_native_focus(proc)
                return None, 'fatal'
        sys.stderr.write('alsa_play: native focus timed out\n')
        sys.stderr.flush()
        stop_native_focus(proc)
        return None, 'unavailable'
    except KeyboardInterrupt:
        stop_native_focus(proc)
        raise


def stop_native_focus(proc):
    """Release the focus token (stdin release) and reap the helper."""
    if proc is None:
        return
    try:
        if proc.poll() is None:
            try:
                proc.stdin.write('release\n')
                proc.stdin.flush()
            except Exception:
                pass
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=0.6)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=0.4)
                    except Exception:
                        pass
        else:
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
    finally:
        for stream in (proc.stdin, proc.stdout):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass


def realtime():
    """
    给播放器设置 SCHED_RR 实时优先级，减少车机繁忙时（例如泊车摄像头运行）播放任务被延迟造成的杂音。服务以 root 运行，返回 ja 或失败原因。
    """
    try:
        os.sched_setscheduler(0, os.SCHED_RR, os.sched_param(5))
        return 'ja'
    except Exception as e:
        return 'nein (%s)' % (getattr(e, 'strerror', None) or e.__class__.__name__)


def realtime_parent():
    """
    若设置 ICONIX_RT_PARENT，给 Node 服务的主线程设置低于播放器的实时优先级，减少音频欠载。
    RESET_ON_FORK 阻止子进程继承实时优先级。设置失败时尝试普通调度优先级。
    """
    if os.environ.get('ICONIX_RT_PARENT') != '1':
        return None
    try:
        pid = os.getppid()
        if pid <= 1:
            return None
        os.sched_setscheduler(pid, os.SCHED_RR | os.SCHED_RESET_ON_FORK, os.sched_param(2))
        return 'ja'
    except Exception as e:
        # 实时调度不可用时，提高播放器和服务的普通进程优先级。
        for p in (0, pid):
            try:
                os.setpriority(os.PRIO_PROCESS, p, -10)
            except Exception:
                pass
        return 'nein (%s)' % (getattr(e, 'strerror', None) or e.__class__.__name__)


def release_parent(rp, gain):
    """停止播放后恢复服务的普通调度，除非另一个播放器即将接手。"""
    gain.poll()
    if rp == 'ja' and not gain.keep_rt:
        try:
            os.sched_setscheduler(os.getppid(), os.SCHED_OTHER, os.sched_param(0))
        except Exception:
            pass


def on_sigterm(_sig, _frame):
    raise KeyboardInterrupt()       # 当作正常结束，先做清理。


class Conceal:
    """
    短暂欠载时从最后一个值向后播放近期缓冲并在 FADE_MS 内淡出，减轻直接插入静音产生的刺耳声。
    新数据到达后在 RESUME_MS 内淡入。
    """
    FADE_MS, RESUME_MS = 30, 6

    def __init__(self, rate, channels):
        self.ch = channels
        self.keep = max(1, rate * 20 // 1000)
        self.fade = max(1, rate * self.FADE_MS // 1000)
        self.resume = max(1, rate * self.RESUME_MS // 1000)
        self.tail = array.array('h')
        self.pos, self.active = 0, False

    def remember(self, data):
        n = self.keep * self.ch * 2
        if len(data) >= n:
            self.tail = array.array('h', data[-n:])
        elif data:
            self.tail = array.array('h', (self.tail.tobytes() + data)[-n:])

    def audible(self):
        return any(v > 60 or v < -60 for v in self.tail)

    def start(self):
        if not self.active:
            self.active, self.pos = True, 0

    def fill(self, n):
        """来回读取最近一段音频并衰减，生成 n 帧续接数据。"""
        ch, t = self.ch, self.tail
        m = len(t) // ch
        out = array.array('h', bytes(2 * n * ch))
        if m < 2:
            self.pos += n
            return out
        span = 2 * (m - 1)
        for i in range(n):
            p = self.pos + i
            g = 1.0 - float(p) / self.fade
            if g <= 0:
                break
            k = (p + 1) % span
            j = (m - 1 - k) if k < m else (k - (m - 1))
            for c in range(ch):
                out[i * ch + c] = int(t[j * ch + c] * g)
        self.pos += n
        return out

    def join(self, data):
        """将中断后的第一批新数据淡入到续接尾音。"""
        if not self.active or not data:
            return data
        ch = self.ch
        a = array.array('h', data)
        n = min(self.resume, len(a) // ch)
        if n:
            f = self.fill(n)
            for i in range(n):
                r = (i + 1.0) / n
                for c in range(ch):
                    k = i * ch + c
                    a[k] = int(a[k] * r + f[k] * (1.0 - r))
        self.active = False
        return a.tobytes()


class Gain:
    """
    从 fd 3 接收服务传来的 G <系数>，在输出末端设置增益。
    更新覆盖已经预写的音频，避免增益变化落后于旋钮操作。约 15 毫秒内平滑变化，可能超过 TOP 时降低增益以避免削波。
    """
    TOP, PART = 31000.0, 64

    def __init__(self, rate, channels):
        self.ch = channels
        self.step = min(1.0, self.PART / (rate * 0.005))
        self.back = self.PART / (rate * 0.4)
        self.g, self.want, self.lim = 1.0, 1.0, 1.0
        self.buf = b''
        self.fresh = True       # 首次播放直接应用初值。
        self.keep_rt = False    # 即将切换播放器时让服务保留实时优先级。
        self.fds = []
        if os.environ.get('ICONIX_CTL') == '1':
            try:
                os.set_blocking(3, False)
                self.fds = [3]
            except Exception:
                self.fds = []

    def poll(self):
        while self.fds:
            try:
                d = os.read(3, 4096)
            except BlockingIOError:
                return
            except OSError:
                d = b''
            if not d:
                self.fds = []
                return
            lines = (self.buf + d).split(b'\n')
            self.buf = lines.pop()[-64:]
            for x in lines:
                if x == b'K':
                    self.keep_rt = True
                elif x[:2] == b'G ':
                    try:
                        v = float(x[2:])
                    except ValueError:
                        continue
                    if 0.0 <= v <= 16.0:
                        self.want = v

    def run(self, data):
        if self.fresh and data:
            self.fresh, self.g = False, self.want
        if not data or (self.g == 1.0 and self.want == 1.0 and self.lim == 1.0):
            return data
        n = self.PART * self.ch * 2
        out = []
        for i in range(0, len(data), n):
            p = data[i:i + n]
            peak = audioop.max(p, 2) if audioop is not None else max(map(abs, array.array('h', p)))
            self.g += (self.want - self.g) * self.step
            if abs(self.want - self.g) < 0.0005:
                self.g = self.want
            need = min(1.0, self.TOP / (peak * self.g)) if peak * self.g > self.TOP else 1.0
            self.lim = need if need < self.lim else min(need, self.lim + self.back)
            k = self.g * self.lim
            if audioop is not None:
                out.append(audioop.mul(p, 2, k))
            else:
                out.append(array.array('h', [int(v * k) for v in array.array('h', p)]).tobytes())
        return b''.join(out)


def cmd_play(dev, rate, latency_us=200000, channels=2, port_channels=None, native_map=False, focus=None):
    lib = load_alsa()
    smartx_lock(dev)
    port_ch = int(port_channels or channels)
    h, e = open_pcm(lib, dev, rate, latency_us, channels=port_ch)
    if not h and latency_us > 30000:
        # 通道不接受较大缓冲，退回较小缓冲。
        h, e = open_pcm(lib, dev, rate, 30000, channels=port_ch)
    if not h:
        sys.stderr.write('alsa_play: %s (%s)\n' % (e, dev))
        sys.stderr.flush()
        return 2
    bsize, psize = ctypes.c_ulong(0), ctypes.c_ulong(0)
    lib.snd_pcm_get_params(h, ctypes.byref(bsize), ctypes.byref(psize))
    rt = realtime()
    rp = realtime_parent()
    if rp is not None:
        rt += ', Dienst ' + rp
    sys.stderr.write('alsa_play: spielt auf %s mit %d Hz, %d Kanal/Kanäle, Puffer %d ms, Periode %d ms, Echtzeit %s\n' % (
        dev, rate, port_ch, bsize.value * 1000 // max(1, rate), psize.value * 1000 // max(1, rate), rt))
    sys.stderr.flush()
    if native_map and focus is not None:
        # The player waits for this before starting its audio decoder.  Focus
        # may be held by CarPlay for minutes; starting the decoder only now
        # makes it begin at the current video position, not at the position
        # from before the wait.
        try:
            os.write(1, b'R\n')
        except OSError:
            pass
    frame_bytes = 2 * channels
    out_frame_bytes = 2 * port_ch
    chunk = 1024 * frame_bytes
    pending = b''
    # 通过标准输出向 engine.js 回报 P <已播放帧数>，让服务只补足所需数据。没有反馈时管道中可能积压约 1 秒的音频。
    # 只计服务提供的帧，启动或欠载时脚本补入的静音不计。否则服务会多写音频，每次欠载使延迟增加至少 10 毫秒，直到播放器重新启动。
    total = 0
    own = 0      # 脚本自行补入的静音帧数。
    delay = ctypes.c_long(0)

    def report():
        # ALSA 默认等待缓冲填满才启动。若缓冲大于服务预写量，会一直静音。
        if total > 0 and lib.snd_pcm_state(h) == SND_PCM_STATE_PREPARED:
            lib.snd_pcm_start(h)
        if lib.snd_pcm_delay(h, ctypes.byref(delay)) < 0:
            return
        try:
            os.write(1, ('P %d\n' % max(0, total - own - max(0, delay.value))).encode())
        except OSError:
            pass
    # 服务卡顿时，在缓冲读完前补入静音。否则 SmartX 会循环播放旧内容并产生尖叫声。
    # 通过 underrun 告知服务加大预写量。
    guard = max(1, rate * 12 // 1000)          # 缓冲剩余不足 12 毫秒就补入静音。
    fill_n = max(1, rate * 10 // 1000)         # 每次补 10 毫秒。
    zeros = bytes(fill_n * out_frame_bytes)
    conceal = Conceal(rate, channels)
    gain = Gain(rate, channels)

    def map_out(data, frames):
        if native_map:
            return map_native_frames(data, frames, channels=channels)
        if port_ch != channels:
            raise ValueError('unsupported channel mapping')
        return data

    fd = sys.stdin.fileno()
    fills = 0
    stalled = False
    # 首先写入 20 毫秒静音，避免读到 SmartX 环形缓冲中的旧数据。
    for _ in range(2):
        w = lib.snd_pcm_writei(h, zeros, fill_n)
        if w > 0:
            total += w
            own += w
    try:
        while True:
            if focus is not None:
                rc = focus.poll()
                if rc is not None:
                    sys.stderr.write('alsa_play: native focus lost (helper exit %s)\n' % rc)
                    sys.stderr.flush()
                    return 3
            if total > 0:
                d = delay.value if lib.snd_pcm_delay(h, ctypes.byref(delay)) >= 0 else 0
                wait = max(0.002, (d - guard) / float(rate))
                ready = select.select([fd] + gain.fds, [], [], wait)[0]
                if gain.fds and gain.fds[0] in ready:
                    gain.poll()
                    if fd not in ready:
                        continue
                if not ready:
                    r = lib.snd_pcm_delay(h, ctypes.byref(delay))
                    if r < 0:
                        lib.snd_pcm_recover(h, int(r), 1)
                        delay.value = 0
                    if delay.value < guard:
                        conceal.start()
                        w = lib.snd_pcm_writei(
                            h, map_out(gain.run(conceal.fill(fill_n).tobytes()), fill_n), fill_n)
                        if w > 0:
                            total += w
                            own += w
                            # 每次卡顿只在第一次补帧时通知服务，以便累计欠载并增加预写量。发动机关闭或静音时无需上报。
                            if not stalled and conceal.audible():
                                fills += 1
                                sys.stderr.write('underrun!!! (Stille nachgelegt, #%d)\n' % fills)
                                sys.stderr.flush()
                            stalled = True
                            report()
                        elif w < 0:
                            lib.snd_pcm_recover(h, int(w), 1)
                    continue
            data = os.read(fd, chunk)
            if not data:
                break
            stalled = False
            data = pending + data
            n = len(data) // frame_bytes
            pending = data[n * frame_bytes:]
            raw = conceal.join(data[:n * frame_bytes])
            gain.poll()
            buf = gain.run(raw)
            mapped = map_out(buf, n)
            off = 0
            while off < n:
                w = lib.snd_pcm_writei(h, mapped[off * out_frame_bytes:], n - off)
                if w < 0:
                    if w in (-EPIPE, -ESTRPIPE) and conceal.audible():
                        sys.stderr.write('underrun!!!\n')
                        sys.stderr.flush()
                    r = lib.snd_pcm_recover(h, int(w), 1)
                    if r < 0:
                        sys.stderr.write('alsa_play: write: %s\n' % err(lib, r))
                        sys.stderr.flush()
                        return 3
                    # 输出暂时中断后淡入余下内容，避免出现电平跳变。
                    conceal.start()
                    conceal.pos = conceal.fade
                    buf = buf[:off * frame_bytes] + conceal.join(buf[off * frame_bytes:])
                    mapped = map_out(buf, n)
                    continue
                off += w
                total += w
            conceal.remember(raw)
            report()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    finally:
        release_parent(rp, gain)
        lib.snd_pcm_close(h)
    return 0


def cmd_native(rate=48000):
    """ID8: hold DynamicMediaPlayer focus and write stereo PCM to dynamic media port."""
    focus, failure = start_native_focus()
    if focus is None:
        return 4 if failure == 'unavailable' else 2
    try:
        rc = cmd_play(NATIVE_PORT, rate, 200000, 2, port_channels=NATIVE_CHANNELS,
                      native_map=True, focus=focus)
        # A native port that is still held by the previous writer (often the
        # one that just lost focus to CarPlay) is transient; a distinct code
        # lets the player keep retrying instead of treating it as a fatal
        # audio configuration error.
        return 5 if rc == 2 else rc
    except KeyboardInterrupt:
        return 0
    finally:
        stop_native_focus(focus)


class RingError(Exception):
    pass


class Ring:
    """
    SmartX 通道在共享内存中的环形缓冲区（/dev/shm/smartx_<通道>_p_ringbuffer）。
    Intel AVB-AudioModules 的 IasAudioRingBufferReal.hpp 定义了 9 个 32 位字段：周期大小、周期数、声道数、零值、读写位置、格式、采样字节数和填充量。另有 4 个标志位和相对数据指针。各声道连续存放。
    缓冲头的位置不固定。只有唯一位置的全部字段均匹配才访问共享内存。
    """
    HEAD = struct.Struct('<9I4Bq')
    FORMATS = {1: ('f', 4), 2: ('h', 2), 3: ('i', 4)}

    def __init__(self, path, write=False):
        self.path = path
        fd = os.open(path, os.O_RDWR if write else os.O_RDONLY)
        try:
            st = os.fstat(fd)
            self.ino, self.size = st.st_ino, st.st_size
            if self.size < 1024 or self.size > 1 << 24:
                raise RingError('Größe %d' % self.size)
            self.mm = mmap.mmap(fd, self.size, access=mmap.ACCESS_WRITE if write else mmap.ACCESS_READ)
        finally:
            os.close(fd)
        hits = self._locate()
        if len(hits) != 1:
            raise RingError('Aufbau unbekannt (%d Treffer)' % len(hits))
        self.off, h = hits[0]
        self.period, self.periods, self.channels = h[0], h[1], h[2]
        self.frames = self.period * self.periods
        self.code, self.width = self.FORMATS[h[6]]
        self.static = (h[0], h[1], h[2], h[6], h[7])
        base = self.off + 40 + h[13]
        self.planes = []
        if write:
            span = self.frames * self.width
            mv = memoryview(self.mm)
            self.planes = [mv[base + c * span:base + (c + 1) * span].cast(self.code) for c in range(min(2, self.channels))]

    @classmethod
    def check(cls, h, off, size):
        per, num, ch, _max, r, w, fmt, ss, lvl, shared, init, rp, wp, rel = h
        if not (16 <= per <= 16384 and 2 <= num <= 256 and 1 <= ch <= 32 and _max <= 64 and fmt in cls.FORMATS):
            return False
        if ss != cls.FORMATS[fmt][1] or shared != 1 or init != 1 or rp > 1 or wp > 1:
            return False
        n = per * num
        if r >= n or w >= n or lvl > n:
            return False
        base = off + 40 + rel
        return base > 0 and base % 4 == 0 and base + n * ch * ss <= size

    def _locate(self):
        data = self.mm[:]
        if b'_ringBufferReal' not in data:
            raise RingError('Name fehlt')
        out = []
        for off in range(0, self.size - self.HEAD.size, 8):
            # 先检查共享标志和就绪标志是否都为 1。
            if data[off + 36] != 1 or data[off + 37] != 1:
                continue
            h = self.HEAD.unpack_from(data, off)
            if self.check(h, off, self.size):
                out.append((off, h))
        return out

    def state(self):
        """返回读位置、写位置和填充量。通道重建导致缓冲头不匹配时抛出 RingError。"""
        for _ in range(8):
            h = self.HEAD.unpack_from(self.mm, self.off)
            if (h[0], h[1], h[2], h[6], h[7]) != self.static or h[4] >= self.frames or h[5] >= self.frames or h[8] > self.frames:
                raise RingError('Kopf geändert')
            # 位置和填充量可能在两次写入之间暂时不匹配，重新读取。
            if (h[5] - h[4] - h[8]) % self.frames == 0:
                break
        return h[4], h[5], h[8]

    def replaced(self):
        try:
            return os.stat(self.path).st_ino != self.ino
        except OSError:
            return True

    def close(self):
        for p in self.planes:
            p.release()
        self.planes = []
        try:
            self.mm.close()
        except BufferError:
            pass


class Mixer:
    """
    将声浪加入音乐缓冲。若混合后剩余幅度不足，先将音乐降至最多 DUCK_MIN，再降低混合信号以免削波。
    增益按音频块平滑调整，左右声道使用同一增益。
    """
    GAIN, TOP, DUCK_MIN, PARTS = 1.0, 30500.0, 0.75, 8

    def __init__(self, ring):
        self.ring = ring
        self.duck, self.lim = 1.0, 1.0
        self.fast = audioop is not None and ring.code in 'hi'

    def _read(self, p, pos, n):
        a = min(n, self.ring.frames - pos)
        d = p[pos:pos + a].tobytes()
        return d + p[0:n - a].tobytes() if a < n else d

    def _write(self, p, pos, n, data):
        a = min(n, self.ring.frames - pos)
        src = memoryview(data).cast('B').cast(self.ring.code)
        p[pos:pos + a] = src[:a]
        if a < n:
            p[0:n - a] = src[a:]

    def _ramp(self, g0, g1):
        """分块构造增益曲线，前两段完成衰减，恢复则覆盖整块。"""
        k = self.PARTS
        if g1 < g0:
            return [(g0 + g1) * 0.5] + [g1] * (k - 1)
        return [g0 + (g1 - g0) * (i + 1) / k for i in range(k)]

    def _next(self, old, want, n, low):
        # 约 0.4 秒后恢复。
        return want if want < old else min(want, old + (1.0 - low) * n / 19200.0)

    def add(self, pos, stereo):
        """处理从环形缓冲帧 pos 开始的声浪，格式为 48 kHz 双声道 S16LE。"""
        n = len(stereo) // 4
        if not n:
            return
        (self._add_fast if self.fast else self._add_slow)(pos, n, stereo)

    def _add_fast(self, pos, n, stereo):
        planes, w = self.ring.planes, self.ring.width
        if len(planes) > 1:
            eng = [audioop.tomono(stereo, 2, 1, 0), audioop.tomono(stereo, 2, 0, 1)]
        else:
            eng = [audioop.tomono(stereo, 2, 0.5, 0.5)]
        pe = max(audioop.max(e, 2) for e in eng)
        calm = self.duck == 1.0 and self.lim == 1.0
        if pe == 0 and calm:
            return
        music = [self._read(p, pos, n) for p in planes]
        scale = 1.0 if w == 2 else 1.0 / 65536.0
        pm = max(audioop.max(m, w) for m in music) * scale
        if calm and pm + pe <= self.TOP:
            for p, m, e in zip(planes, music, eng):
                self._write(p, pos, n, audioop.add(m, e if w == 2 else audioop.lin2lin(e, 2, 4), w))
            return
        want = 1.0 if pm + pe <= self.TOP or pm <= 0 else max(self.DUCK_MIN, min(1.0, (self.TOP - pe) / pm))
        d0, d1 = self.duck, self._next(self.duck, want, n, self.DUCK_MIN)
        k = max(1, n // self.PARTS)
        cuts = [(i * k, n if i == self.PARTS - 1 else min(n, (i + 1) * k)) for i in range(self.PARTS)]
        dg = self._ramp(d0, d1)
        half = []
        for m, e in zip(music, eng):
            m4 = m if w == 4 else audioop.lin2lin(m, 2, 4)
            e4 = audioop.mul(audioop.lin2lin(e, 2, 4), 4, 0.5)
            m4 = b''.join(audioop.mul(m4[a * 4:b * 4], 4, 0.5 * g) for (a, b), g in zip(cuts, dg))
            half.append(audioop.add(m4, e4, 4))          # 混合时保持一半幅度，避免溢出。
        peak = max(audioop.max(x, 4) for x in half) / 32768.0
        l0, l1 = self.lim, self._next(self.lim, min(1.0, self.TOP / peak) if peak > 0 else 1.0, n, 0.5)
        lg = self._ramp(l0, l1)
        for p, x in zip(planes, half):
            out = b''.join(audioop.mul(x[a * 4:b * 4], 4, 2.0 * g) for (a, b), g in zip(cuts, lg))
            self._write(p, pos, n, out if w == 4 else audioop.lin2lin(out, 4, 2))
        self.duck, self.lim = d1, l1

    def _add_slow(self, pos, n, stereo):
        ring, code = self.ring, self.ring.code
        planes = ring.planes
        a = array.array('h', stereo)
        eng = [a[0::2], a[1::2]] if len(planes) > 1 else [[(x + y) * 0.5 for x, y in zip(a[0::2], a[1::2])]]
        pe = max(max(max(e), -min(e)) for e in eng)
        if pe <= 0 and self.duck == 1.0 and self.lim == 1.0:
            return
        unit = {'h': 1.0, 'i': 1.0 / 65536.0, 'f': 32768.0}[code]
        music = []
        for p in planes:
            m = array.array(code, self._read(p, pos, n))
            music.append(m if unit == 1.0 else [v * unit for v in m])
        pm = max(max(max(m), -min(m)) for m in music)
        want = 1.0 if pm + pe <= self.TOP or pm <= 0 else max(self.DUCK_MIN, min(1.0, (self.TOP - pe) / pm))
        d0, d1 = self.duck, self._next(self.duck, want, n, self.DUCK_MIN)
        st = (d1 - d0) / n
        sums = []
        for m, e in zip(music, eng):
            if d0 == 1.0 and d1 == 1.0:
                sums.append(list(map(operator.add, m, e)))
            else:
                sums.append([v * (d0 + st * i) + x for i, (v, x) in enumerate(zip(m, e), 1)])
        peak = max(max(max(x), -min(x)) for x in sums)
        l0, l1 = self.lim, self._next(self.lim, min(1.0, self.TOP / peak) if peak > 0 else 1.0, n, 0.5)
        if l0 != 1.0 or l1 != 1.0:
            q = min(n, 64) if l1 < l0 else n
            st = (l1 - l0) / q
            sums = [[v * (l0 + st * i if i < q else l1) for i, v in enumerate(x, 1)] for x in sums]
        for p, x in zip(planes, sums):
            x = [32767.0 if v > 32767.0 else (-32767.0 if v < -32767.0 else v) for v in x]
            if code == 'h':
                out = array.array('h', map(int, x))
            elif code == 'i':
                out = array.array('i', [int(v * 65536.0) for v in x])
            else:
                out = array.array('f', [v / 32768.0 for v in x])
            self._write(p, pos, n, out)
        self.duck, self.lim = d1, l1


class Upsample:
    """将双声道 S16LE 从 24 kHz 转成 48 kHz。优先用 audioop.ratecv，否则用四点权重 (-1, 9, 9, -1) / 16 插值。"""

    def __init__(self, gain):
        self.gain, self.state, self.hist = gain, None, [[0.0] * 3, [0.0] * 3]

    def run(self, data):
        if audioop is not None:
            out, self.state = audioop.ratecv(data, 2, 2, 24000, 48000, self.state)
            return audioop.mul(out, 2, self.gain)
        a = array.array('h', data)
        out = array.array('h', bytes(len(a) * 4))
        for c in (0, 1):
            h = self.hist[c] + [v * self.gain for v in a[c::2]]
            self.hist[c] = h[-3:]
            out[c::4] = array.array('h', map(int, h[1:-2]))
            out[c + 2::4] = array.array('h', [int(max(-32767.0, min(32767.0, (9.0 * (p + q) - o - r) * 0.0625)))
                                              for o, p, q, r in zip(h, h[1:], h[2:], h[3:])])
        return out.tobytes()


def cmd_mix(channel, rate=24000, idle_exit_ms=0):
    """
    将标准输入的双声道 S16LE 声浪混入 48 kHz SmartX 音乐流。
    由 CarPlay 等原进程继续写入音乐。脚本在 SmartX 读取新音乐前约 10～20 毫秒混入声浪。
    该路径无需申请音频管理器连接，仍由旋钮控制音乐，音乐音量和播放状态不变。
    """
    path = os.path.join(os.environ.get('ICONIX_SHM_DIR', '/dev/shm'), 'smartx_%s_p_ringbuffer' % channel)
    if rate != 24000:
        sys.stderr.write('alsa_play: mix: Rate %d\n' % rate)
        return 2
    try:
        ring = Ring(path, write=True)
    except (OSError, RingError, ValueError) as e:
        sys.stderr.write('alsa_play: Musikstrom %s: %s\n' % (channel, e))
        sys.stderr.flush()
        return 2
    rt = realtime()
    rp = realtime_parent()
    if rp is not None:
        rt += ', Dienst ' + rp
    sys.stderr.write('alsa_play: mischt in %s (%d x %d Frames, %d Kanäle, Format %s), Puffer %d ms, Periode %d ms, Echtzeit %s\n' % (
        channel, ring.periods, ring.period, ring.channels, ring.code, ring.frames // 48, ring.period // 48, rt))
    sys.stderr.flush()
    fd = sys.stdin.fileno()
    os.set_blocking(fd, False)
    # 服务的 24 kHz 数据从队列的 qpos 读取，done 是累计消耗的帧数。
    queue, qpos, done, eof = bytearray(), 0, 0, False
    max_queue = int(rate * 1.0)     # at most one second ahead; the pipe then backpressures ffmpeg
    mixer, conceal, gain = Mixer(ring), Conceal(rate, 2), Gain(rate, 2)
    up = Upsample(mixer.GAIN)
    ready = bytearray()             # 已转换成 48 kHz 但尚未混入的少量帧。
    wlast, moved, live = None, 0.0, False
    idle_at, replaced_at, reported = time.monotonic(), 0.0, -1
    started_at, idle_since = time.monotonic(), None
    fills, stalled, lates, closing = 0, False, 0, 0.0

    def have():
        return (len(queue) - qpos) // 4

    def drop(n):
        nonlocal qpos, done
        qpos += n * 4
        done += n
        if qpos > 65536:
            del queue[:qpos]
            qpos = 0

    def take(k):
        """取服务的 k 帧。缺帧时由 Conceal 平滑续接，避免突然静音。"""
        nonlocal fills, stalled
        n = min(k, have())
        data = bytes(queue[qpos:qpos + n * 4])
        drop(n)
        if n:
            data = conceal.join(data)
            conceal.remember(data)
            stalled = False
        if n < k:
            conceal.start()
            data += conceal.fill(k - n).tobytes()
            if not stalled and not eof and conceal.audible():
                fills += 1
                sys.stderr.write('underrun!!! (Stille nachgelegt, #%d)\n' % fills)
                sys.stderr.flush()
            stalled = True
        return gain.run(data)

    def frames48(n):
        """返回 n 帧 48 kHz 双声道 S16LE。"""
        while len(ready) < n * 4:
            ready.extend(up.run(take((n * 4 - len(ready) + 7) // 8)))
        out = bytes(ready[:n * 4])
        del ready[:n * 4]
        return out

    first = False
    # SmartX 整批读取一个周期后才更新读位置，读取周期可能大于通道周期。
    guard = min(max(ring.period, 512), ring.frames // 2)
    poll = min(0.004, ring.period / 48000.0 / 2.0)
    try:
        while True:
            # 读取服务提交的音频。
            gain.poll()
            while not eof:
                room_frames = max_queue - have()
                if room_frames <= 0:
                    break
                try:
                    d = os.read(fd, min(65536, room_frames * 4))
                except BlockingIOError:
                    break
                if not d:
                    eof = True
                    break
                queue += d
            now = time.monotonic()
            if eof:
                # stdin EOF means no more samples, not that the queued ones are
                # disposable.  While the music ring is live, play the whole
                # queue out (the producer can only be one second ahead).
                if not closing:
                    closing = now + 0.25
                drained = not have() and not ready and (not conceal.active or conceal.pos >= conceal.fade)
                if not live or (drained and now > closing):
                    break
            # 检查缓冲区是否有新的音乐。
            try:
                r, w, lvl = ring.state()
                if now - replaced_at > 0.5:
                    replaced_at = now
                    if ring.replaced():
                        raise RingError('Kanal neu angelegt')
            except RingError as e:
                sys.stderr.write('alsa_play: Musikstrom: %s\n' % e)
                sys.stderr.flush()
                return 3
            if wlast is None:
                wlast = w
            new = (w - wlast) % ring.frames
            if new:
                idle_since = None
                if not live:
                    live = True
                    # 丢弃暂停前残余音频，从最新数据开始淡入。
                    drop(max(0, have() - rate // 20 - ring.frames // 2))
                    del ready[:]
                    conceal.start()
                    conceal.pos = conceal.fade
                    stalled, first = True, True
                moved, start = now, wlast
                wlast = w
                valid = min(new, lvl)                    # 只混入尚未被读取的帧，缓冲重置后可能更少。
                safe = max(0, lvl - guard)               # 队首帧可能正在被 SmartX 读取，预留保护区。
                use = min(valid, safe)
                lost = new - use
                if lost:
                    # 该段音乐已被读取，跳过对应的声浪。
                    if not first and valid == new:
                        frames48(lost)
                        # 恢复时平滑淡入。
                        conceal.start()
                        conceal.pos = conceal.fade
                    if not first and conceal.audible():
                        lates += 1
                        if lates <= 5 or lates % 50 == 0:
                            sys.stderr.write('underrun!!! (Musik schon gelesen, #%d)\n' % lates)
                            sys.stderr.flush()
                    start = (w - use) % ring.frames
                if use:
                    mixer.add(start, frames48(use))
                    first = False
                idle_at = now
            elif live and now - moved > 0.3:
                live = False
                idle_at = now
                idle_since = now
            if idle_exit_ms and not live:
                ref = idle_since if idle_since is not None else started_at
                if now - ref >= idle_exit_ms / 1000.0:
                    sys.stderr.write('alsa_play: music stream idle for %d ms; leaving fallback mix\n' % idle_exit_ms)
                    sys.stderr.flush()
                    return 6
            # 音乐暂停时实时丢弃服务音频，使合成继续运行并在恢复时使用新鲜数据。
            if not live:
                n = min(have(), int((now - idle_at) * rate))
                if n > 0:
                    drop(n)
                    idle_at += n / float(rate)
                if now - idle_at > 0.5:
                    idle_at = now - 0.5
                conceal.tail = array.array('h')
            # 回报已消耗的帧数，扣除缓冲中待扬声器播放的部分。最多扣除 20 毫秒，避免大缓冲耗尽服务的预写余量。
            p = max(0, done - (min(lvl, 960) // 2 if live else 0))
            if p != reported:
                reported = p
                try:
                    os.write(1, ('P %d\n' % p).encode())
                except OSError:
                    break
            time.sleep(poll)
    except KeyboardInterrupt:
        pass
    finally:
        release_parent(rp, gain)
        ring.close()
    return 0


def cmd_rings():
    """只读列出 SmartX 和 AVB 环形缓冲结构及活动状态，供音频诊断使用。"""
    d = os.environ.get('ICONIX_SHM_DIR', '/dev/shm')
    out, open_ = [], []
    for n in sorted(os.listdir(d)):
        m = re.match(r'(smartx|avb)_(.+)_p_ringbuffer$', n)
        if not m:
            continue
        try:
            open_.append((m.group(1), m.group(2), Ring(os.path.join(d, n))))
        except Exception as e:
            out.append({'bar': m.group(1), 'name': m.group(2), 'error': str(e)[:80]})
    seen = dict((i, [set(), []]) for i in range(len(open_)))
    end = time.monotonic() + 0.6
    while time.monotonic() < end:
        for i, (_b, _n, r) in enumerate(open_):
            try:
                a, b, lvl = r.state()
                seen[i][0].add(b)
                seen[i][1].append(lvl)
            except RingError:
                pass
        time.sleep(0.004)
    for i, (b, n, r) in enumerate(open_):
        lv = seen[i][1] or [0]
        out.append({'bar': b, 'name': n, 'period': r.period, 'periods': r.periods, 'ch': r.channels, 'fmt': r.code,
                    'alive': len(seen[i][0]) > 1, 'min': min(lv), 'max': max(lv), 'off': r.off, 'size': r.size})
        r.close()
    print(json.dumps({'rings': out}))


if __name__ == '__main__':
    a = sys.argv[1:]
    signal.signal(signal.SIGTERM, on_sigterm)
    try:
        if len(a) >= 3 and a[0] == 'play':
            sys.exit(cmd_play(a[1], int(a[2]), int(a[3]) if len(a) > 3 else 200000, int(a[4]) if len(a) > 4 else 2))
        elif len(a) >= 2 and a[0] == 'mix':
            sys.exit(cmd_mix(a[1], int(a[2]) if len(a) > 2 else 24000, int(a[3]) if len(a) > 3 else 0))
        elif a and a[0] == 'native':
            sys.exit(cmd_native(int(a[1]) if len(a) > 1 else 48000))
        elif a and a[0] == 'rings':
            cmd_rings()
        else:
            sys.stderr.write(__doc__)
            sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(0)
    except OSError as e:
        if a and a[0] == 'rings':
            print(json.dumps({'rings': [], 'error': str(e)}))
        else:
            sys.stderr.write('alsa_play: %s\n' % e)
        sys.exit(4)
