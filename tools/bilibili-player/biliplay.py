#!/usr/bin/env python3
"""bilibili-player：为车机上的哔哩哔哩应用解码 B 站视频并交给 mgu-render 显示。

由 MGU Store 以 root 工具安装（systemd 服务 bilibili-player.service），运行在 mgu-python 下。
职责：
  - 控制 Socket（默认 /run/bilibili-player/ctl.sock，0666）：一行一个 JSON 请求与响应；
  - 视频：ffmpeg 解码为 rawvideo I420，按 fps 节奏写入 /dev/shm/mgu-video-bili
    （mgu-render 视频协议：64 字节头 + 3 个槽的 I420 环形缓冲）；
  - 音频：另一个 ffmpeg 解码为 S16LE，经 alsa_play.py 写入 SmartX：
      * mix:<通道>：混入 CarPlay / Android Auto 音乐环形缓冲；
      * native：向 DynamicMediaPlayer 申请媒体焦点，拿到焦点后才启动音频解码，
        从当时的画面位置写入 ID8 的动态媒体 8 声道端口。焦点被 CarPlay/Android Auto
        占用且它的音乐环正在写入时，自动改用 mix；音乐停止后再切回 native；
      * smartx:<叠加通道>：由应用的 audio_route.js 通过音频管理器接到扬声器；
  - 暂停/继续用停止读取 + SIGSTOP/SIGCONT；跳转通过重新启动带 -ss 的 ffmpeg 实现。

请求：
  {"op":"ping"} / {"op":"status"}
  {"op":"play","id":"...","videoUrl":"...","audioUrl":"...","headers":{"Referer":"...","User-Agent":"..."},
   "audioDevice":"native"、"mix:CarPlayMain_CF_48_STEREO"、
     "smartx:Media_Overlay_Converter_Source_CF_24_MONO" 或 "off",
   "decodeWidth":854,"decodeHeight":480,"fps":24,"duration":405,"startAt":0}
  {"op":"pause"} / {"op":"resume"} / {"op":"seek","to":12.5} / {"op":"stop"}

为了在没有车机的电脑上测试，支持 --tcp 127.0.0.1:端口、--frame 临时文件与 --ffmpeg 自定义命令；
这些选项只用于测试，服务单元不使用。
"""
import argparse
import asyncio
import json
import os
import re
import shlex
import shutil
import signal
import struct
import sys
import time

VERSION = '0.2.1'
MAGIC = 0x4656474D          # 'MGVF'
NSLOT = 3
HDR = 64
MAX_FRAME_BYTES = 12 * 1024 * 1024
MIX_CHANNELS = ('CarPlayMain_CF_48_STEREO', 'AndroidAutoMedia_CF_48_STEREO')
MAX_AUDIO_RESTARTS = int(os.environ.get('BILIPLAY_AUDIO_RETRIES', '6'))
MIX_FALLBACK_IDLE_MS = 2500     # CarPlay fallback: return to native after the music ring stops this long
NATIVE_MIX_FIRST_PROBE_S = 1.2  # native focus wait before the first CarPlay music-ring look
NATIVE_MIX_PROBE_INTERVAL_S = 4.0


def log(msg):
    sys.stdout.write('%s bilibili-player: %s\n' % (time.strftime('%Y-%m-%dT%H:%M:%S'), msg))
    sys.stdout.flush()


def resolve_device(dev):
    """smartx:<名称> 解析为 plug:smartx:<实际通道>，与 iconix-audiod 的 engine.resolveSmartx 一致。"""
    if not dev or dev == 'off':
        return None
    if dev.startswith('smartx:'):
        want = dev[7:]
        names = []
        try:
            for n in os.listdir('/dev/shm'):
                m = re.match(r'^smartx_(.+)_p_connection$', n)
                if m:
                    names.append(m.group(1))
        except OSError:
            pass
        hit = want if want in names else None
        if not hit:
            base = re.sub(r'_CF_\d+.*$', '', want)
            hit = next((n for n in sorted(names) if n == base or n.startswith(base + '_')), None)
        if not hit:
            hit = want
        return 'plug:smartx:' + hit
    return dev


def audio_format(dev):
    """返回 ALSA 输出的 (采样率, 声道数)。叠加通道为 24 kHz 单声道；其他设备按 48 kHz 双声道。"""
    if not dev:
        return None
    if 'smartx:' in dev:
        m = re.search(r'_CF_(\d+)', dev)
        rate = int(m.group(1)) * 1000 if m else 48000
        return rate, (1 if 'MONO' in dev.upper() else 2)
    return 48000, 2


class FrameWriter:
    """mgu-render 视频帧文件：64 字节头，随后 NSLOT 个 w*h*3/2 的 I420 帧。"""

    def __init__(self, path, w, h):
        self.path = path
        self.w = w
        self.h = h
        self.fsize = w * h * 3 // 2
        self.seq = 0
        self.slot = NSLOT - 1
        # Windows 的 os.open 默认是文本模式（会把 0x0A 写成 0D 0A），必须加 O_BINARY 才能按协议写二进制帧。
        self.fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0), 0o644)
        try:
            os.chmod(path, 0o644)
        except OSError:
            pass
        # magic, version, w, h, seq, slot, nslot, matrix(1=BT.709), range(0=limited), 7 个保留字
        header = struct.pack('<16I', MAGIC, 1, w, h, 0, self.slot, NSLOT, 1, 0, 0, 0, 0, 0, 0, 0, 0)
        os.lseek(self.fd, 0, os.SEEK_SET)
        os.write(self.fd, header)
        os.ftruncate(self.fd, HDR + NSLOT * self.fsize)

    def write(self, data):
        if len(data) != self.fsize:
            raise ValueError('frame size %d, expected %d' % (len(data), self.fsize))
        self.slot = (self.slot + 1) % NSLOT
        os.lseek(self.fd, HDR + self.slot * self.fsize, os.SEEK_SET)
        os.write(self.fd, data)
        # 协议要求：先填槽，再更新 slot，最后 seq + 1。
        os.lseek(self.fd, 20, os.SEEK_SET)
        os.write(self.fd, struct.pack('<I', self.slot))
        self.seq += 1
        os.lseek(self.fd, 16, os.SEEK_SET)
        os.write(self.fd, struct.pack('<I', self.seq))

    def close(self):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None


class Player:
    def __init__(self, opts):
        self.ffmpeg = opts.get('ffmpeg') or 'ffmpeg'
        self.alsa = opts.get('alsa') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'alsa_play.py')
        self.frame_path = opts.get('frame') or '/dev/shm/mgu-video-bili'
        self.status_path = opts.get('status') or '/tmp/bilibili-player.json'
        self.state = 'idle'
        self.id = None
        self.error = None
        self.frames = 0
        self.w = 0
        self.h = 0
        self.fps = 24.0
        self.duration = 0.0
        self.start_media = 0.0
        self.run_elapsed = 0.0
        self.run_clock = None
        self.paused = False
        self.gen = 0
        self.req = None
        self.fw = None
        self.audio = 'off'
        self.video_proc = None
        self.audio_procs = []
        self.video_task = None
        self.audio_task = None
        self.stderr_tasks = []
        self.last_seq = 0
        self.video_err = []
        self.audio_err = []
        self.audio_source = 'off'
        self.audio_dev = 'off'
        self.audio_t0 = 0.0
        self.audio_epoch = 0
        self.audio_restarts = 0
        self.audio_failures = 0
        self.audio_preferred = 'off'
        self.audio_fallback = False

    # ---------- 时间与状态 ----------
    def _elapsed(self):
        if self.paused or self.run_clock is None:
            return self.run_elapsed
        return self.run_elapsed + (time.monotonic() - self.run_clock)

    def position(self):
        pos = self.start_media + self._elapsed()
        if self.duration and pos > self.duration:
            pos = self.duration
        return max(0.0, pos)

    def public_state(self):
        if self.paused and self.state in ('loading', 'playing'):
            return 'paused'
        return self.state

    def status(self):
        st = {
            'ok': True, 'version': VERSION, 'id': self.id, 'state': self.public_state(),
            'position': round(self.position(), 3), 'duration': self.duration,
            'width': self.w, 'height': self.h, 'fps': self.fps, 'frames': self.frames,
            'audio': self.audio, 'error': self.error, 'at': int(time.time() * 1000),
            'source': self.audio_source, 'audio_restarts': self.audio_restarts
        }
        self._write_status(st)
        return st

    def _write_status(self, st):
        try:
            tmp = self.status_path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(st, f, ensure_ascii=False)
            os.replace(tmp, self.status_path)
        except OSError:
            pass

    def _touch(self):
        try:
            self._write_status(self.status())
        except Exception:
            pass

    async def probe_mix(self):
        """检测正在播放的 CarPlay / Android Auto 音乐环形缓冲（alsa_play.py rings，约 0.6 秒）。"""
        try:
            proc = await asyncio.create_subprocess_exec(
                sys.executable, self.alsa, 'rings', stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await asyncio.wait_for(proc.communicate(), 4.0)
            j = json.loads(out.decode('utf-8', 'replace') or '{}')
            rings = j.get('rings') or []
            active, present = [], []
            for r in rings:
                if (r.get('bar') == 'smartx' and r.get('name') in MIX_CHANNELS
                        and int(r.get('ch') or 0) == 2 and r.get('fmt') in ('h', 'i')):
                    if r.get('name') not in present:
                        present.append(r.get('name'))
                    if r.get('alive'):
                        active.append(r.get('name'))
            active = [n for n in MIX_CHANNELS if n in active]
            present = [n for n in MIX_CHANNELS if n in present]
            # 正在播放的流优先；都暂停时只要环形缓冲存在就选它——mix 助手会等到音乐恢复后继续混入，
            # 这样用户先开视频、后播音乐也能有声音，而不是直接判定“没有音频”。
            preferred = (active + present)[0] if (active or present) else None
            return {
                'ok': True, 'active': active, 'present': present, 'preferred': preferred,
                'rings': [{'name': r.get('name'), 'alive': bool(r.get('alive')), 'ch': r.get('ch'), 'fmt': r.get('fmt')}
                          for r in rings if r.get('bar') == 'smartx'][:12]
            }
        except Exception as e:
            return {'ok': False, 'error': str(e), 'active': [], 'present': [], 'preferred': None}

    async def _active_mix_channel(self, gen, epoch):
        """Return a CarPlay/Android Auto music ring that is being written now, or None."""
        try:
            probe = await asyncio.wait_for(self.probe_mix(), 5.0)
        except asyncio.CancelledError:
            raise
        except Exception:
            return None
        if gen != self.gen or epoch != self.audio_epoch:
            return None
        active = probe.get('active') if probe and probe.get('ok') else None
        channel = str(active[0]) if active else ''
        return channel if channel in MIX_CHANNELS else None

    # ---------- ffmpeg 参数 ----------
    def _header_arg(self):
        h = (self.req or {}).get('headers') or {}
        out = ''
        for k in h:
            if h[k]:
                out += '%s: %s\r\n' % (k, h[k])
        return out

    def _ffmpeg_base(self):
        cmd = shlex.split(self.ffmpeg)
        return cmd + ['-hide_banner', '-loglevel', 'error', '-nostdin']

    def _ff_env(self):
        """ffmpeg 通过应用启动的本机 CDN 代理访问 B 站；代理在 App 的 uid 下联网（mgu-uplink 放行）。"""
        env = os.environ.copy()
        proxy = (self.req or {}).get('proxy') or ''
        if proxy:
            for k in ('http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'):
                env[k] = proxy
        return env

    def _video_args(self):
        r = self.req
        args = self._ffmpeg_base() + ['-headers', self._header_arg()]
        proxy = (r or {}).get('proxy') or ''
        if proxy:
            args += ['-http_proxy', proxy]
        if self.start_media > 0.05:
            args += ['-ss', '%.3f' % self.start_media]
        args += ['-i', r['videoUrl'], '-an', '-sn', '-dn',
                 '-vf', 'fps=%s,scale=%d:%d:flags=fast_bilinear' % (self.fps, self.w, self.h),
                 '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1']
        return args

    def _audio_args(self, rate, channels, start=None):
        r = self.req
        args = self._ffmpeg_base() + ['-headers', self._header_arg()]
        proxy = (r or {}).get('proxy') or ''
        if proxy:
            args += ['-http_proxy', proxy]
        at = self.start_media if start is None else start
        if at > 0.05:
            args += ['-ss', '%.3f' % at]
        args += ['-i', r['audioUrl'], '-vn', '-sn', '-dn',
                 '-ac', str(channels), '-ar', str(rate), '-f', 's16le', 'pipe:1']
        return args

    def ffmpeg_ok(self):
        try:
            first = shlex.split(self.ffmpeg)[0]
        except Exception:
            return False
        if os.path.sep in first:
            return os.path.isfile(first)
        return shutil.which(first) is not None

    @staticmethod
    def _int(v, default=0):
        try:
            return int(v)
        except (TypeError, ValueError):
            return default

    # ---------- 控制 ----------
    async def play(self, req):
        try:
            await self.stop()
            if not req.get('videoUrl'):
                raise ValueError('缺少 videoUrl')
            w = self._int(req.get('decodeWidth'))
            h = self._int(req.get('decodeHeight'))
            fps = float(req.get('fps') or 24)
            if w < 16 or h < 16 or w > 2048 or h > 2048 or w % 2 or h % 2:
                raise ValueError('解码尺寸必须是 16..2048 的偶数')
            if w * h * 3 > MAX_FRAME_BYTES:
                raise ValueError('单帧超过 mgu-render 的 12 MiB 限制')
            if fps < 1 or fps > 60:
                raise ValueError('fps 必须在 1..60 之间')
            if not self.ffmpeg_ok():
                raise ValueError('ffmpeg 不可用: ' + self.ffmpeg)
            self.req = req
            self.audio_preferred = str(req.get('audioDevice') or 'off')
            self.id = str(req.get('id') or '')
            self.duration = float(req.get('duration') or 0)
            self.fps = fps
            self.w, self.h = w, h
            self.start_media = max(0.0, float(req.get('startAt') or 0))
            self.run_elapsed = 0.0
            self.run_clock = time.monotonic()
            self.paused = False
            self.frames = 0
            self.error = None
            self.state = 'loading'
            self.audio = 'off'
            self.audio_restarts = 0
            self.audio_failures = 0
            self.audio_fallback = False
            self.fw = FrameWriter(self.frame_path, w, h)
            self._touch()
            self.gen += 1
            gen = self.gen
            await self._kill_procs()
            if gen == self.gen:
                await self._start_run(gen)
            return {'ok': True, 'id': self.id}
        except Exception as e:
            self.state = 'error'
            self.error = str(e)
            try:
                await self._kill_procs()
            except Exception:
                pass
            self._touch()
            log('play failed: %s' % e)
            raise

    async def _start_run(self, gen):
        if gen != self.gen:
            return
        self.video_err = []
        self.audio_err = []
        # 视频
        proc = await asyncio.create_subprocess_exec(
            *self._video_args(), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=self._ff_env())
        self.video_proc = proc
        self.video_task = asyncio.ensure_future(self._video_loop(gen, proc))
        self._drain('video', proc.stderr)
        # 音频（可选）
        dev = self.req.get('audioDevice') or 'off'
        self.audio_dev = dev
        if dev != 'off' and self.req.get('audioUrl'):
            try:
                await self._start_audio_mode(gen, dev, self.start_media)
            except Exception as e:
                self.audio = 'error'
                self.audio_source = dev
                log('audio start failed: %s' % e)
        else:
            self.audio = 'off'
            self.audio_source = 'off'
        self._touch()
        log('run %d started: %dx%d @ %.1f fps, audio=%s' % (gen, self.w, self.h, self.fps, self.audio))

    def _drain(self, what, stream):
        async def run():
            try:
                while True:
                    line = await stream.readline()
                    if not line:
                        break
                    text = line.decode('utf-8', 'replace').strip()
                    if text:
                        log('%s: %s' % (what, text[:400]))
                        tail = self.video_err if what == 'video' else (self.audio_err if what == 'audio-ffmpeg' else None)
                        if tail is not None:
                            tail.append(text[:300])
                            if len(tail) > 12:
                                del tail[0]
            except Exception:
                pass
        t = asyncio.ensure_future(run())
        self.stderr_tasks.append(t)
        def dropped(_t):
            try:
                self.stderr_tasks.remove(_t)
            except ValueError:
                pass
        t.add_done_callback(dropped)

    def _drain_alsa_stdout(self, proc, ready):
        """Consume alsa_play's stdout; its 'R' line says focus and PCM are ready."""
        async def run():
            try:
                while True:
                    line = await proc.stdout.readline()
                    if not line:
                        break
                    if line.strip() == b'R':
                        ready.set()
            except Exception:
                pass
        t = asyncio.ensure_future(run())
        self.stderr_tasks.append(t)
        def dropped(_t):
            try:
                self.stderr_tasks.remove(_t)
            except ValueError:
                pass
        t.add_done_callback(dropped)

    async def _start_audio_mode(self, gen, dev, start=None):
        if dev == 'native':
            if self.audio_preferred == 'native':
                # A CarPlay / Android Auto music ring that is being written
                # right now can carry our sound without taking its focus.
                # Check before asking for native focus so Bili does not pause
                # a phone's music just to start its own playback.
                epoch = self.audio_epoch
                channel = await self._active_mix_channel(gen, epoch)
                if gen != self.gen or epoch != self.audio_epoch:
                    return
                if channel:
                    self.audio_fallback = True
                    await self._start_mix(gen, channel, self.position(), fallback=True)
                    return
            self.audio_fallback = False
            await self._start_native(gen)
        elif dev.startswith('mix:'):
            fallback = bool(self.audio_fallback and self.audio_preferred == 'native')
            await self._start_mix(gen, dev[4:], start, fallback=fallback)
        else:
            await self._start_audio(gen, dev, start)

    def _audio_generation(self):
        self.audio_epoch += 1
        self.audio_t0 = time.monotonic()
        return self.audio_epoch

    def _hold_if_paused(self, *procs):
        if not self.paused:
            return
        for p in procs:
            try:
                os.kill(p.pid, signal.SIGSTOP)
            except (ProcessLookupError, OSError, AttributeError):
                pass

    async def _start_audio(self, gen, dev, start=None):
        resolved = resolve_device(dev)
        rate, channels = audio_format(dev)
        epoch = self._audio_generation()
        ffa = await asyncio.create_subprocess_exec(
            *self._audio_args(rate, channels, start), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=self._ff_env())
        self.audio_procs.append(ffa)
        self._drain('audio-ffmpeg', ffa.stderr)
        alsa = await asyncio.create_subprocess_exec(
            sys.executable, self.alsa, 'play', resolved, str(rate), '200000', str(channels),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
        self.audio_procs.append(alsa)
        self._drain('alsa', alsa.stderr)
        if gen != self.gen or epoch != self.audio_epoch:
            await self._stop_proc(ffa)
            await self._stop_proc(alsa)
            return
        self._hold_if_paused(ffa, alsa)
        self.audio = 'on'
        self.audio_source = 'alsa:' + str(dev)
        self.audio_task = asyncio.ensure_future(self._audio_loop(gen, ffa, alsa, dev, epoch))
        log('audio -> %s (%d Hz, %d ch, from %.2fs)' % (resolved, rate, channels, start or 0.0))

    async def _start_mix(self, gen, channel, start=None, fallback=False):
        """把 24 kHz 双声道 S16LE 混入正在播放的 CarPlay / Android Auto 音乐环形缓冲（48 kHz 立体声）。"""
        if channel not in MIX_CHANNELS:
            raise ValueError('unsupported music channel: ' + channel)
        epoch = self._audio_generation()
        ffa = await asyncio.create_subprocess_exec(
            *self._audio_args(24000, 2, start), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=self._ff_env())
        self.audio_procs.append(ffa)
        self._drain('audio-ffmpeg', ffa.stderr)
        alsa_args = [sys.executable, self.alsa, 'mix', channel, '24000']
        if fallback:
            alsa_args.append(str(MIX_FALLBACK_IDLE_MS))
        alsa = await asyncio.create_subprocess_exec(
            *alsa_args,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
        self.audio_procs.append(alsa)
        self._drain('alsa-mix', alsa.stderr)
        if gen != self.gen or epoch != self.audio_epoch:
            await self._stop_proc(ffa)
            await self._stop_proc(alsa)
            return
        self._hold_if_paused(ffa, alsa)
        self.audio = 'on'
        self.audio_source = 'mix:' + channel
        self.audio_fallback = bool(fallback)
        if fallback:
            self.audio_failures = 0
        self.audio_task = asyncio.ensure_future(self._audio_loop(gen, ffa, alsa, 'mix:' + channel, epoch))
        log('audio mix -> %s (24 kHz stereo input, from %.2fs%s)' % (
            channel, start or 0.0, ', CarPlay fallback' if fallback else ''))

    async def _start_native(self, gen):
        """ID8: start the focus writer first; the audio decoder follows once focus is held.

        CarPlay can hold the speakers for minutes.  The old order started the
        audio ffmpeg before the wait, so when focus came back the sound began
        at the position from before the wait, behind the picture.  Here only
        the small writer waits; _native_loop starts the decoder at the current
        video position the moment R says the SmartX port is ours.
        """
        epoch = self._audio_generation()
        alsa = await asyncio.create_subprocess_exec(
            sys.executable, self.alsa, 'native', '48000',
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.audio_procs.append(alsa)
        self._drain('alsa-native', alsa.stderr)
        ready = asyncio.Event()
        self._drain_alsa_stdout(alsa, ready)
        if gen != self.gen or epoch != self.audio_epoch:
            await self._stop_proc(alsa)
            return
        self._hold_if_paused(alsa)
        self.audio = 'on'
        self.audio_source = 'native'
        self.audio_fallback = False
        self.audio_task = asyncio.ensure_future(self._native_loop(gen, alsa, epoch, ready))
        log('audio native -> ID8 dynamic media (waiting for focus)')

    async def _native_loop(self, gen, alsa, epoch, ready):
        try:
            next_probe = time.monotonic() + NATIVE_MIX_FIRST_PROBE_S
            while True:
                if gen != self.gen or epoch != self.audio_epoch:
                    return
                if ready.is_set() and alsa.returncode is None:
                    break
                if alsa.returncode is not None or self.state in ('idle', 'ended', 'error'):
                    break
                now = time.monotonic()
                if now >= next_probe:
                    if self.paused:
                        next_probe = now + 0.5
                    else:
                        channel = await self._active_mix_channel(gen, epoch)
                        if gen != self.gen or epoch != self.audio_epoch:
                            return
                        if channel:
                            if ready.is_set() and alsa.returncode is None:
                                break
                            log('audio native: %s is playing; switching to mix while focus is held' % channel)
                            await self._stop_proc(alsa)
                            self.audio_procs = [p for p in self.audio_procs
                                                if p is not alsa and p.returncode is None]
                            if gen != self.gen or epoch != self.audio_epoch:
                                return
                            try:
                                await self._start_mix(gen, channel, self.position(), fallback=True)
                            except asyncio.CancelledError:
                                return
                            except Exception as e:
                                log('audio mix fallback failed: %s' % e)
                                await self._retry_after_audio_end(gen, 'native', epoch, None, alsa, -1, 4)
                            return
                        next_probe = time.monotonic() + NATIVE_MIX_PROBE_INTERVAL_S
                await asyncio.sleep(0.05)
            if not ready.is_set() or alsa.returncode is not None:
                try:
                    arc2 = await asyncio.wait_for(alsa.wait(), 2.0)
                except asyncio.CancelledError:
                    return
                except Exception:
                    arc2 = alsa.returncode if alsa.returncode is not None else -1
                await self._retry_after_audio_end(gen, 'native', epoch, None, alsa, -1, arc2)
                return
            # The writer owns focus and the SmartX port.  Use the position of
            # this moment so a long focus wait never leaves the sound behind.
            pos = self.position()
            try:
                ffa = await asyncio.create_subprocess_exec(
                    *self._audio_args(48000, 2, pos), stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE, env=self._ff_env())
            except asyncio.CancelledError:
                return
            except Exception as e:
                log('audio native start failed: %s' % e)
                await self._retry_after_audio_end(gen, 'native', epoch, None, alsa, -1, -1)
                return
            self.audio_procs.append(ffa)
            self._drain('audio-ffmpeg', ffa.stderr)
            if gen != self.gen or epoch != self.audio_epoch:
                await self._stop_proc(ffa)
                return
            self._hold_if_paused(ffa)
            self.audio_t0 = time.monotonic()
            self.audio_failures = 0
            log('audio native -> ID8 dynamic media (48 kHz stereo input, from %.2fs)' % pos)
            await self._audio_loop(gen, ffa, alsa, 'native', epoch)
        except asyncio.CancelledError:
            return

    async def _audio_backoff(self, gen, epoch, delay):
        """等待重启；期间若暂停、换视频或停止则不占用额外资源。"""
        wait = max(0.0, float(delay))
        while True:
            if gen != self.gen or epoch != self.audio_epoch or self.state in ('idle', 'ended', 'error'):
                return False
            if self.paused:
                await asyncio.sleep(0.1)
                continue
            if wait <= 0:
                return True
            step = min(0.1, wait)
            await asyncio.sleep(step)
            wait -= step

    async def _audio_loop(self, gen, ffa, alsa, dev, epoch):
        try:
            try:
                while True:
                    data = await ffa.stdout.read(32768)
                    if not data:
                        break
                    if gen != self.gen or epoch != self.audio_epoch:
                        return
                    alsa.stdin.write(data)
                    await alsa.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                pass
            except asyncio.CancelledError:
                return
            except Exception as e:
                if gen == self.gen and epoch == self.audio_epoch:
                    log('audio loop: %s' % e)
            finally:
                try:
                    alsa.stdin.close()
                except Exception:
                    pass
            # 等两个进程退出，但绝不让卡死的子进程无限阻塞后面的重启或 seek。
            try:
                arc = await asyncio.wait_for(ffa.wait(), 2.0)
            except asyncio.CancelledError:
                return
            except Exception:
                try:
                    ffa.kill()
                except Exception:
                    pass
                arc = -1
            try:
                # The mix helper may still be draining its one-second queue and
                # the pipe after the audio ffmpeg exits; do not cut that tail.
                arc2 = await asyncio.wait_for(alsa.wait(), 4.0 if dev.startswith('mix:') else 2.0)
            except asyncio.CancelledError:
                return
            except Exception:
                try:
                    alsa.kill()
                except Exception:
                    pass
                arc2 = -1
            if gen != self.gen or epoch != self.audio_epoch:
                return
            await self._retry_after_audio_end(gen, dev, epoch, ffa, alsa, arc, arc2)
        except asyncio.CancelledError:
            return

    async def _retry_after_audio_end(self, gen, dev, epoch, ffa, alsa, arc, arc2):
        """Reconnect audio while the video keeps playing.

        A native focus loss is a normal interruption (CarPlay took the
        speakers), not a broken audio stream.  Retrying must not exhaust a
        six-attempt budget and leave the rest of the video silent.  The focus
        writer itself waits for the next grant; only after that does
        _native_loop start a fresh decoder at the current picture position.
        """
        if gen != self.gen or epoch != self.audio_epoch:
            return
        if self.state in ('idle', 'ended', 'error'):
            return
        if self.duration and self.position() >= self.duration - 1.0:
            return
        native = dev == 'native'
        fallback_mix = (not native and dev.startswith('mix:') and self.audio_fallback
                        and self.audio_preferred == 'native')
        # 3 focus lost, 4 focus still held by another source, 5 SmartX port
        # temporarily busy while the previous writer closes.  These are
        # normal interruptions while CarPlay owns the speakers; they are
        # retried indefinitely and do not count as audio failures.
        transient = (native and arc2 in (3, 4, 5)) or fallback_mix
        self.audio_procs = [p for p in self.audio_procs
                            if p is not ffa and p is not alsa and p.returncode is None]
        now = time.monotonic()
        if not native and self.audio_t0 and now - self.audio_t0 > 15.0:
            self.audio_restarts = 0
        self.audio_restarts += 1
        tail = (' ' + self.audio_err[-1]) if self.audio_err else ''
        if native and not transient:
            self.audio_failures += 1
        if (native and not transient and self.audio_failures > MAX_AUDIO_RESTARTS) or \
                (not native and not fallback_mix and self.audio_restarts > MAX_AUDIO_RESTARTS):
            self.audio = 'error'
            log('audio stopped after %d %s (ffmpeg %s, alsa %s)%s' % (
                self.audio_failures if native else self.audio_restarts,
                'native failures' if native else 'restarts', arc, arc2, tail))
            self._touch()
            return
        delay = min(2.0, 0.4 * min(self.audio_restarts, 5))
        if native and transient:
            log('audio interrupted (ffmpeg %s, alsa %s); retry %d in %.1fs%s' % (
                arc, arc2, self.audio_restarts, delay, tail))
        elif native:
            log('audio failed (ffmpeg %s, alsa %s); retry %d/%d in %.1fs%s' % (
                arc, arc2, self.audio_failures, MAX_AUDIO_RESTARTS, delay, tail))
        elif fallback_mix:
            log('audio fallback mix ended (ffmpeg %s, alsa %s); retry %d in %.1fs%s' % (
                arc, arc2, self.audio_restarts, delay, tail))
        else:
            log('audio ended early (ffmpeg %s, alsa %s); restart %d/%d in %.1fs%s' % (
                arc, arc2, self.audio_restarts, MAX_AUDIO_RESTARTS, delay, tail))
        self.audio = 'on'
        if not await self._audio_backoff(gen, epoch, delay):
            return
        if gen != self.gen or epoch != self.audio_epoch:
            return
        pos = self.position()
        newdev = dev
        if dev.startswith('mix:') and self.audio_fallback:
            # A fallback mix ends when its music ring stops (or the ring is
            # replaced).  With active music keep mixing; without it go back
            # to the car's native media focus.
            channel = await self._active_mix_channel(gen, epoch)
            if gen != self.gen or epoch != self.audio_epoch:
                return
            if channel:
                newdev = 'mix:' + channel
            else:
                newdev = self.audio_preferred or 'native'
                self.audio_fallback = False
                log('audio fallback mix: music ring stopped; trying %s' % newdev)
        elif dev.startswith('mix:'):
            try:
                probe = await asyncio.wait_for(self.probe_mix(), 5.0)
            except asyncio.CancelledError:
                return
            except Exception:
                probe = None
            if gen != self.gen or epoch != self.audio_epoch:
                return
            if probe and probe.get('preferred'):
                newdev = 'mix:' + str(probe['preferred'])
        try:
            await self._start_audio_mode(gen, newdev, pos)
        except asyncio.CancelledError:
            return
        except Exception as e:
            self.audio = 'error'
            self.audio_source = newdev
            log('audio restart failed: %s' % e)
            self._touch()

    async def _video_loop(self, gen, proc):
        fsize = self.w * self.h * 3 // 2
        k = 0
        try:
            while True:
                data = await proc.stdout.readexactly(fsize)
                if gen != self.gen:
                    return
                while self.paused and gen == self.gen:
                    await asyncio.sleep(0.02)
                if gen != self.gen:
                    return
                due = k / self.fps
                while True:
                    el = self._elapsed()
                    if el >= due:
                        break
                    await asyncio.sleep(min(0.05, max(0.004, due - el)))
                    if gen != self.gen:
                        return
                if gen != self.gen:
                    return
                self.fw.write(data)
                k += 1
                self.frames += 1
                if self.state == 'loading':
                    self.state = 'playing'
                    self._touch()
                    log('playing (first frame %dx%d)' % (self.w, self.h))
        except asyncio.IncompleteReadError:
            pass
        except asyncio.CancelledError:
            return
        except Exception as e:
            if gen == self.gen:
                self.state = 'error'
                self.error = '视频解码失败: %s' % e
                self._touch()
                log(self.error)
            return
        if gen != self.gen:
            return
        try:
            rc = await proc.wait()
        except Exception:
            rc = -1
        if gen != self.gen:
            return
        if rc != 0:
            self.state = 'error'
            tail = self.video_err[-1] if self.video_err else ''
            self.error = '视频解码中断（ffmpeg 退出码 %s）%s' % (rc, ('：' + tail[:160]) if tail else '')
        else:
            self.state = 'ended'
        if self.run_clock is not None and not self.paused:
            self.run_elapsed += time.monotonic() - self.run_clock
        self.run_clock = None
        self.paused = False
        self._touch()
        log('video done: rc=%s frames=%d state=%s' % (rc, k, self.state))
        await self._kill_audio()

    async def pause(self):
        if self.state in ('loading', 'playing') and not self.paused:
            self.run_elapsed += time.monotonic() - (self.run_clock or time.monotonic())
            self.run_clock = None
            self.paused = True
            for p in self.audio_procs:
                try:
                    os.kill(p.pid, signal.SIGSTOP)
                except (ProcessLookupError, OSError, AttributeError):
                    pass
            self._touch()
        return {'ok': True}

    async def resume(self):
        if self.paused:
            self.run_clock = time.monotonic()
            self.paused = False
            for p in self.audio_procs:
                try:
                    os.kill(p.pid, signal.SIGCONT)
                except (ProcessLookupError, OSError, AttributeError):
                    pass
            self._touch()
        return {'ok': True}

    async def seek(self, to):
        if self.state not in ('playing', 'loading', 'paused'):
            return {'ok': False, 'error': '当前没有可跳转的播放'}
        if self.duration:
            to = min(max(0.0, to), self.duration)
        else:
            to = max(0.0, to)
        log('seek -> %.2fs' % to)
        # 先停掉旧的 ffmpeg（终止进程可能耗时），再开始新一段的计时；否则 kill 的时间会被算成播放进度。
        self.gen += 1
        gen = self.gen
        self.audio_epoch += 1
        self.start_media = to
        self.run_elapsed = 0.0
        self.run_clock = time.monotonic()
        self.paused = False
        self.state = 'loading'
        self.audio_restarts = 0
        self.audio_failures = 0
        self.audio_fallback = False
        self._touch()
        await self._kill_procs()
        if gen != self.gen:
            return {'ok': True}
        try:
            await self._start_run(gen)
        except Exception as e:
            if gen == self.gen:
                self.state = 'error'
                self.error = str(e)
                self._touch()
            log('seek failed: %s' % e)
            return {'ok': False, 'error': str(e)}
        return {'ok': True}

    async def stop(self):
        self.gen += 1
        await self._kill_procs()
        for t in ([self.video_task, self.audio_task] + self.stderr_tasks):
            if t is not None and not t.done():
                t.cancel()
        self.video_task = None
        self.audio_task = None
        self.stderr_tasks = []
        self.state = 'idle'
        self.id = None
        self.error = None
        self.paused = False
        self.run_elapsed = 0.0
        self.run_clock = None
        self.start_media = 0.0
        self.frames = 0
        self.audio = 'off'
        self.req = None
        self._touch()
        return {'ok': True}

    async def _kill_audio(self):
        self.audio_epoch += 1
        procs = list(self.audio_procs)
        for p in procs:
            await self._stop_proc(p)
        self.audio_procs = []
        if self.audio_task is not None and not self.audio_task.done():
            self.audio_task.cancel()
        self.audio_task = None
        self.audio = 'off'

    async def _kill_procs(self):
        self.audio_epoch += 1
        procs = list(self.audio_procs)
        self.audio_procs = []
        if self.video_proc is not None:
            procs.insert(0, self.video_proc)
            self.video_proc = None
        for p in procs:
            await self._stop_proc(p)
        if self.video_task is not None and not self.video_task.done():
            self.video_task.cancel()
        if self.audio_task is not None and not self.audio_task.done():
            self.audio_task.cancel()

    async def _stop_proc(self, p):
        if p is None or p.returncode is not None:
            return
        try:
            try:
                os.kill(p.pid, signal.SIGCONT)
            except (ProcessLookupError, OSError, AttributeError):
                pass
            p.terminate()
        except (ProcessLookupError, OSError):
            pass
        try:
            await asyncio.wait_for(p.wait(), 0.6)
        except asyncio.TimeoutError:
            try:
                p.kill()
            except Exception:
                pass
            try:
                await asyncio.wait_for(p.wait(), 0.6)
            except asyncio.TimeoutError:
                log('child pid %s did not exit after SIGKILL; continuing' % p.pid)
            except Exception:
                pass


async def dispatch(player, req):
    op = req.get('op')
    if op == 'ping':
        return {'ok': True, 'version': VERSION, 'ffmpeg': player.ffmpeg_ok(), 'state': player.public_state()}
    if op == 'status':
        return player.status()
    if op == 'audio_probe':
        return await player.probe_mix()
    if op == 'play':
        return await player.play(req)
    if op == 'pause':
        return await player.pause()
    if op == 'resume':
        return await player.resume()
    if op == 'seek':
        return await player.seek(float(req.get('to') or 0))
    if op == 'stop':
        return await player.stop()
    return {'ok': False, 'error': 'unknown op'}


async def handle_client(reader, writer, player):
    try:
        while True:
            line = await reader.readline()
            if not line:
                break
            try:
                req = json.loads(line.decode('utf-8'))
                if not isinstance(req, dict):
                    raise ValueError('bad request')
                resp = await dispatch(player, req)
            except Exception as e:
                resp = {'ok': False, 'error': str(e)}
            writer.write((json.dumps(resp, ensure_ascii=False) + '\n').encode('utf-8'))
            await writer.drain()
    except (ConnectionResetError, BrokenPipeError, asyncio.CancelledError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def amain(args):
    player = Player({'ffmpeg': args.ffmpeg, 'alsa': args.alsa, 'frame': args.frame, 'status': args.status})
    log('version %s, ffmpeg %s (%s), frame %s' % (
        VERSION, args.ffmpeg, 'ok' if player.ffmpeg_ok() else 'MISSING', args.frame))
    if args.tcp:
        host, port = args.tcp.rsplit(':', 1)
        server = await asyncio.start_server(lambda r, w: handle_client(r, w, player), host, int(port))
        log('listening tcp %s:%s' % (host, port))
    else:
        try:
            os.makedirs(os.path.dirname(args.socket), exist_ok=True)
        except OSError:
            pass
        try:
            os.unlink(args.socket)
        except FileNotFoundError:
            pass
        server = await asyncio.start_unix_server(lambda r, w: handle_client(r, w, player), path=args.socket)
        try:
            os.chmod(args.socket, 0o666)
        except OSError:
            pass
        log('listening %s' % args.socket)
    async with server:
        await server.serve_forever()


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    p = argparse.ArgumentParser(description='Bilibili player daemon for MGU head units')
    p.add_argument('--socket', default='/run/bilibili-player/ctl.sock')
    p.add_argument('--tcp', default='', help='测试用：127.0.0.1:端口，代替 Unix Socket')
    p.add_argument('--frame', default='/dev/shm/mgu-video-bili')
    p.add_argument('--ffmpeg', default='/var/opt/bilibili-player/current/ffmpeg')
    p.add_argument('--alsa', default=os.path.join(here, 'alsa_play.py'))
    p.add_argument('--status', default='/tmp/bilibili-player.json')
    args = p.parse_args()
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
