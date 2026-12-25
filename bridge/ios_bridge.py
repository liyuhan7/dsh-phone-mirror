#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""
dsh-phone-mirror iOS sidecar bridge.

Wraps pymobiledevice3's CoreDevice ScreenStreamServer in a standalone process:
  - Prefers local / .plist.tmp pairing records when Windows AMDS leaves stale .plist files
  - Supplies a cross-platform PyAV AAC-ELD -> s16le 48kHz stereo PCM decoder
  - Auto-mounts the Developer Disk Image (Cryptex1 / Personalized DDI) when needed
  - Supports both USB (usbmux) and Wi-Fi (RemotePairing) userspace tunnels without admin rights
  - Supports promptless USB-to-Wi-Fi RemotePairing bootstrap (`pair-wireless` subcommand)
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import ipaddress
import json
import logging
import math
import os
import plistlib
import shutil
import socket
import urllib.parse
import struct
import sys
import tempfile
import time
from collections import Counter, deque
from functools import partial
from pathlib import Path
from typing import Any, Optional


def _ensure_writable_home() -> Path:
    """Ensure pymobiledevice3's home folder (~/.pymobiledevice3) is writable;
    fall back to a plugin-local home if the OS user profile is restricted."""
    here = Path(__file__).resolve().parent
    candidates = [
        here.parent / ".tmp" / "home",
        Path.home(),
    ]
    chosen: Optional[Path] = None
    for base in candidates:
        target = base / ".pymobiledevice3"
        try:
            if not target.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            probe = target / ".write_probe"
            probe.write_bytes(b"ok")
            chosen = base
            break
        except Exception:
            continue

    if chosen is None:
        for base in candidates:
            if (base / ".pymobiledevice3").is_dir():
                chosen = base
                break
    if chosen is None:
        chosen = candidates[0]

    # Sync any existing .plist records between the candidates so neither path misses records.
    dst_dir = chosen / ".pymobiledevice3"
    for src_base in candidates:
        src_dir = src_base / ".pymobiledevice3"
        if src_dir == dst_dir or not src_dir.is_dir():
            continue
        with contextlib.suppress(Exception):
            for plist_file in src_dir.glob("*.plist"):
                dst_file = dst_dir / plist_file.name
                if not dst_file.exists():
                    shutil.copy2(plist_file, dst_file)

    os.environ["USERPROFILE"] = str(chosen)
    os.environ["HOME"] = str(chosen)
    os.environ["TEMP"] = str(chosen)
    os.environ["TMP"] = str(chosen)
    os.environ["TMPDIR"] = str(chosen)
    tempfile.tempdir = str(chosen)
    return dst_dir


_PMD_HOME = _ensure_writable_home()

import av  # noqa: E402
import pymobiledevice3.common as pmd_common  # noqa: E402
import pymobiledevice3.lockdown as pmd_lockdown  # noqa: E402
import pymobiledevice3.pair_records as pmd_pair_records  # noqa: E402
import pymobiledevice3.remote.core_device.screen_stream as pmd_screen_stream  # noqa: E402
from pymobiledevice3.bonjour import browse_remotepairing  # noqa: E402
from pymobiledevice3.exceptions import (  # noqa: E402
    ConnectionTerminatedError,
    DeviceNotFoundError,
    InvalidServiceError,
    MuxException,
    NotPairedError,
    PairingError,
    PasswordRequiredError,
    RemotePairingCompletedError,
    UserspaceTunnelUnavailableError,
)
from pymobiledevice3.lockdown import create_using_usbmux  # noqa: E402
from pymobiledevice3.remote import tunnel_service, userspace_tunnel  # noqa: E402
from pymobiledevice3.remote.core_device.display_service import DisplayService  # noqa: E402
from pymobiledevice3.remote.core_device.device_info import DeviceInfoService  # noqa: E402
from pymobiledevice3.remote.core_device import hid_service as hs  # noqa: E402
from pymobiledevice3.remote.core_device.hid_service import (  # noqa: E402
    DIGITIZER_SURFACE_TOUCHSCREEN_GESTURE,
    HID_BUTTON_STATE_DOWN,
    HID_BUTTON_STATE_UP,
    build_digitizer_report,
)

# 注册虚拟键盘后的挂载等待：避免附着尚未完成时首键携带 Shift/Cmd 导致修饰键粘滞。
hs.KEYBOARD_ATTACH_SETTLE_SECONDS = 0.28
from pymobiledevice3.remote.core_device.screen_stream import (  # noqa: E402
    ScreenStreamServer,
    hevc_decoder_configuration_record,
)
from pymobiledevice3.remote.remote_service_discovery import RemoteServiceDiscoveryService  # noqa: E402
from pymobiledevice3.remote.tunnel_service import RemotePairingLockdownService  # noqa: E402
from pymobiledevice3.services.amfi import AmfiService  # noqa: E402
from pymobiledevice3.services.mobile_image_mounter import auto_mount  # noqa: E402

pmd_common._HOMEFOLDER = _PMD_HOME


async def _watch_stdin(stop: asyncio.Event) -> None:
    """Node 父进程写入 quit（或关闭 stdin）时请求退出，让 serve() 走正常清理。"""
    loop = asyncio.get_running_loop()
    while True:
        try:
            line = await loop.run_in_executor(None, sys.stdin.readline)
        except Exception:
            stop.set()
            return
        if not line or line.strip().lower() in {"quit", "exit"}:
            stop.set()
            return


def _emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


_orig_get_preferred_pair_record = pmd_pair_records.get_preferred_pair_record


async def _patched_get_preferred_pair_record(
    identifier: str, pairing_records_cache_folder: Path, usbmux_address: Optional[str] = None
) -> Optional[dict[str, Any]]:
    local = pmd_pair_records.get_local_pairing_record(identifier, pairing_records_cache_folder)
    if local is not None:
        return local
    with contextlib.suppress(Exception):
        lockdown_dir = pmd_pair_records.OSUTILS.pair_record_path
        tmp_path = lockdown_dir / f"{identifier}.plist.tmp"
        std_path = lockdown_dir / f"{identifier}.plist"
        if tmp_path.exists():
            if not std_path.exists() or tmp_path.stat().st_mtime >= std_path.stat().st_mtime:
                record = plistlib.loads(tmp_path.read_bytes())
                with contextlib.suppress(Exception):
                    (pairing_records_cache_folder / f"{identifier}.plist").write_bytes(tmp_path.read_bytes())
                return record
    return await _orig_get_preferred_pair_record(
        identifier, pairing_records_cache_folder, usbmux_address=usbmux_address
    )


pmd_pair_records.get_preferred_pair_record = _patched_get_preferred_pair_record
pmd_lockdown.get_preferred_pair_record = _patched_get_preferred_pair_record


# CoreDevice 音频是 AAC-ELD 48 kHz 立体声、每包 480 样本；上游 ASC 记录的是
# 512 样本（frameLengthFlag=0），直接解码会拒帧或错位，这里改为 480 样本的 ASC。
ELD_ASC_48K_STEREO_480 = bytes.fromhex("f8e65000")


class PyAVAACELDDecoder:
    """Decode single AAC-ELD access units (48 kHz stereo, 480 frames/packet) into
    interleaved signed 16-bit little-endian stereo PCM bytes using PyAV/FFmpeg."""

    def __init__(self, magic_cookie: bytes = ELD_ASC_48K_STEREO_480) -> None:
        self._ctx = self._open_decoder()
        self._resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)

    @staticmethod
    def _open_decoder() -> av.CodecContext:
        ctx = av.CodecContext.create("aac", "r")
        ctx.extradata = ELD_ASC_48K_STEREO_480
        ctx.sample_rate = 48000
        ctx.open()
        return ctx

    def decode(self, au: bytes) -> bytes:
        # 静音时设备发 4 字节空包，跳过以免触发解码器重建；保留极小有效帧。
        if len(au) <= 4:
            return b""
        out = bytearray()
        try:
            for frame in self._ctx.decode(av.Packet(au)):
                for resampled in self._resampler.resample(frame):
                    # s16 plane 按对齐补零，只取有效样本以保持 10 ms 时间轴。
                    raw = bytes(resampled.planes[0])
                    out.extend(raw[: resampled.samples * 4])
        except Exception:
            # 坏包就地重建解码器并丢弃该帧，不向上抛。
            self._reset()
            return b""
        return bytes(out)

    def _reset(self) -> None:
        # CodecContext 没有 close()，换新实例交给 GC。
        self._ctx = self._open_decoder()
        self._resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)


pmd_screen_stream.AACELDDecoder = PyAVAACELDDecoder  # type: ignore[misc]
pmd_screen_stream.AAC_ELD_ASC_48K_STEREO_480 = ELD_ASC_48K_STEREO_480  # type: ignore[attr-defined]
ScreenStreamServer._missing_audio_deps = staticmethod(lambda: [])  # type: ignore[method-assign]


def _aac_eld_supported() -> bool:
    """本机 FFmpeg 是否能解 CoreDevice 的 AAC-ELD（AOT 39，480 样本/帧）。"""
    try:
        PyAVAACELDDecoder._open_decoder()
        return True
    except Exception:
        return False


async def _ensure_usb_pairing(lockdown) -> None:
    if lockdown.paired:
        return
    previous = lockdown.pair_record
    try:
        await lockdown.pair()
    except MuxException as exc:
        # PMD 先写本地记录，再交给 usbmuxd；AMDS 拒绝自己的副本时仍须向设备验证。
        if (sys.platform != "win32" or "SavePairRecord request:" not in str(exc)
                or "'Number': 183}" not in str(exc)
                or not lockdown.pair_record or lockdown.pair_record is previous):
            raise
    if not await lockdown.validate_pairing():
        raise NotPairedError("iPhone 未接受此电脑的 USB 信任记录")


def _remote_addresses(answer):
    if sys.platform != "win32":
        return [address.full_ip for address in answer.addresses]

    ipv4 = [address.ip for address in answer.addresses if ":" not in address.ip]
    ipv6 = []
    lan_scopes = _lan_ipv6_scopes(ipv4)
    for address in answer.addresses:
        if ":" not in address.ip:
            continue
        if not ipaddress.ip_address(address.ip).is_link_local:
            ipv6.append(address.ip)
            continue
        # PMD may guess a VPN adapter for fe80::/64. Prefer the LAN inferred from the phone's A record.
        scopes = lan_scopes
        if not scopes and address.iface:
            with contextlib.suppress(OSError):
                scopes = [socket.if_nametoindex(address.iface)]
        ipv6.extend(f"{address.ip}%{scope}" for scope in scopes)
    return ipv4 + ipv6


def _lan_ipv6_scopes(ipv4):
    import ifaddr

    matches = []
    for adapter in ifaddr.get_adapters():
        scopes = {addr.ip[2] for addr in adapter.ips if addr.is_IPv6 and addr.ip[2]}
        for addr in adapter.ips:
            if addr.is_IPv4 and any(ipaddress.ip_address(ip) in ipaddress.ip_network(
                f"{addr.ip}/{addr.network_prefix}", strict=False
            ) for ip in ipv4):
                matches.extend((addr.network_prefix, scope) for scope in sorted(scopes))
    return list(dict.fromkeys(scope for _, scope in sorted(matches, reverse=True)))


# 无线发现与建隧道的总窗口，覆盖多轮 mDNS 查询。
_TUNNEL_WINDOW = 20.0
_BROWSE_WINDOW = 4.0
# RemotePairing 端口固定，禁组播的网络可以直接按 IP 连。
_REMOTE_PAIRING_PORT = 49152
# 手填地址而未选设备时，先用哨兵占位，再从握手和 RSD 获取设备身份。
MANUAL_UDID = "manual"


def _pinned_endpoints(address: str) -> list[tuple[str, int]]:
    """把配置里的无线地址解析成 endpoint 列表，支持逗号分隔多个 ``IP`` 或 ``IP:port``。"""
    endpoints: list[tuple[str, int]] = []
    seen: set[tuple[str, int]] = set()
    for raw in address.split(","):
        item = raw.strip()
        if not item:
            continue
        host, _, port = item.rpartition(":")
        endpoint = (host, int(port)) if host and port.isdigit() else (item, _REMOTE_PAIRING_PORT)
        if endpoint not in seen:
            seen.add(endpoint)
            endpoints.append(endpoint)
    return endpoints



_TUNNEL_RCVBUF = 2 * 1024 * 1024
_TUNNEL_SNDBUF = 1024 * 1024


def _set_tcp_nodelay(sock: Any) -> None:
    if sock is not None:
        with contextlib.suppress(OSError, AttributeError):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)


def _tune_tunnel_socket(sock: Any) -> None:
    """建连前放大收发缓冲并禁 Nagle，让 TCP 握手协商大窗口以吸收画面跳转大帧。"""
    if sock is None:
        return
    _set_tcp_nodelay(sock)
    for opt, size in ((socket.SO_RCVBUF, _TUNNEL_RCVBUF), (socket.SO_SNDBUF, _TUNNEL_SNDBUF)):
        with contextlib.suppress(OSError, AttributeError):
            sock.setsockopt(socket.SOL_SOCKET, opt, size)


_orig_tunnel_create_connection = tunnel_service.create_connection


def _tuned_create_connection(
    address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, **kwargs
):
    if kwargs:
        sock = _orig_tunnel_create_connection(
            address, timeout=timeout, source_address=source_address, **kwargs
        )
        _tune_tunnel_socket(sock)
        return sock
    host, port = address
    err: Optional[OSError] = None
    for af, socktype, proto, _, sa in socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM):
        sock = None
        try:
            sock = socket.socket(af, socktype, proto)
            _tune_tunnel_socket(sock)
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sa)
            return sock
        except OSError as exc:
            err = exc
            if sock is not None:
                sock.close()
    if err is not None:
        raise err
    raise OSError("getaddrinfo returns an empty list")


tunnel_service.create_connection = _tuned_create_connection

_orig_tcp_tunnel_sock_read_task = tunnel_service.RemotePairingTcpTunnel.sock_read_task


async def _batched_tcp_sock_read_task(self) -> None:
    """无线 TCP 隧道改为大块读入 + 内存切片分包，并放宽 StreamReader 暂停阈值。"""
    reader = self._reader
    if reader is None:
        return await _orig_tcp_tunnel_sock_read_task(self)
    if getattr(reader, "_limit", 0) < _TUNNEL_RCVBUF:
        reader._limit = _TUNNEL_RCVBUF
    hdr_size = tunnel_service.IPV6_HEADER_SIZE
    lo_hdr = tunnel_service.LOOPBACK_HEADER
    buf = bytearray()
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                return
            buf.extend(chunk)
            offset = 0
            total = len(buf)
            view = memoryview(buf)
            try:
                while total - offset >= hdr_size:
                    pkt_len = hdr_size + struct.unpack_from(">H", view, offset + 4)[0]
                    if total - offset < pkt_len:
                        break
                    self.tun.write(lo_hdr + bytes(view[offset : offset + pkt_len]))
                    offset += pkt_len
            finally:
                view.release()
            if offset:
                del buf[:offset]
    except (asyncio.IncompleteReadError, ConnectionTerminatedError):
        return
    except OSError as exc:
        self._logger.warning(f"got {exc.__class__.__name__} in sock_read_task")
        return


tunnel_service.RemotePairingTcpTunnel.sock_read_task = _batched_tcp_sock_read_task


# 入站音视频 UDP 旁路：媒体 RTP 包在进入纯 Python pmd-pytcp 协议栈前按目的端口截走，
# 跳过 L2/IPv6/UDP 逐包解析与 Windows 回环 eventfd，出站 RTCP/控制面 TCP 仍走原栈。
_UDP_BYPASS: dict[int, Any] = {}
_UDP_BYPASS_MAX_QUEUE = 2048
_TUN_LO_HDR = userspace_tunnel.LOOPBACK_HEADER
_TUN_LO_LEN = len(_TUN_LO_HDR)
_orig_userspace_udp = userspace_tunnel.UserspaceUdp
_orig_userspace_tun_write = userspace_tunnel.UserspaceTun.write


class _BypassUserspaceUdp(_orig_userspace_udp):
    def __init__(self) -> None:
        super().__init__()
        self._rx: deque[bytes] = deque()
        self._waiter: Optional[asyncio.Future[bytes]] = None
        self._closed = False
        _UDP_BYPASS[self._port] = self

    def feed(self, payload: bytes) -> None:
        if self._closed:
            return
        waiter = self._waiter
        if waiter is not None and not waiter.done():
            self._waiter = None
            waiter.set_result(payload)
            return
        if len(self._rx) >= _UDP_BYPASS_MAX_QUEUE:
            self._rx.popleft()
        self._rx.append(payload)

    async def recv(self, bufsize: int = 65535) -> bytes:
        if self._rx:
            return self._rx.popleft()
        if self._closed:
            raise OSError("UDP socket closed")
        fut: asyncio.Future[bytes] = asyncio.get_running_loop().create_future()
        self._waiter = fut
        try:
            return await fut
        finally:
            if self._waiter is fut:
                self._waiter = None

    def close(self) -> None:
        self._closed = True
        if _UDP_BYPASS.get(self._port) is self:
            _UDP_BYPASS.pop(self._port, None)
        waiter, self._waiter = self._waiter, None
        if waiter is not None and not waiter.done():
            waiter.set_exception(OSError("UDP socket closed"))
        self._rx.clear()
        super().close()


def _fast_userspace_tun_write(self, data: bytes) -> None:
    if _UDP_BYPASS and self._link is not None:
        off = _TUN_LO_LEN if data[:_TUN_LO_LEN] == _TUN_LO_HDR else 0
        rem = len(data) - off
        if rem >= 48 and (data[off] >> 4) == 6 and data[off + 6] == 17:
            dst_port = (data[off + 42] << 8) | data[off + 43]
            target = _UDP_BYPASS.get(dst_port)
            if target is not None:
                addr = self._addr
                if addr:
                    if getattr(self, "_bypass_addr_str", None) != addr:
                        self._bypass_addr_str = addr
                        self._bypass_addr = ipaddress.IPv6Address(addr).packed
                    addr_bytes = self._bypass_addr
                else:
                    addr_bytes = None
                if addr_bytes is None or data[off + 24 : off + 40] == addr_bytes:
                    udp_len = (data[off + 44] << 8) | data[off + 45]
                    if 8 <= udp_len <= rem - 40:
                        self._rx_since_tx = True
                        target.feed(data[off + 48 : off + 40 + udp_len])
                        return
    return _orig_userspace_tun_write(self, data)


userspace_tunnel.UserspaceUdp = _BypassUserspaceUdp  # type: ignore[misc]
userspace_tunnel.UserspaceTun.write = _fast_userspace_tun_write  # type: ignore[method-assign]


async def _attempt_remote_endpoint(
    udid: str, host: str, port: int, timeout: float, autopair: bool = False, *, adopt_record: bool = False,
):
    """连一个 RemotePairing 地址并建 RSD 隧道；失败抛出带阶段信息的 OSError。

    ``autopair`` 用于尚未配对的新设备：由设备弹窗确认后建立配对记录。
    """
    stage = "TCP 建连"
    service_type = (tunnel_service.RemotePairingManualPairingService if autopair
                    else tunnel_service.RemotePairingTunnelService)

    class StagedService(service_type):
        async def _attempt_pair_verify(self):
            nonlocal stage
            stage = "RemotePairing 初始握手"
            await super()._attempt_pair_verify()
            if autopair:
                peer_id = self.handshake_info.get("peerDeviceInfo", {}).get("identifier")
                if peer_id and udid == MANUAL_UDID:
                    self._remote_identifier = peer_id

        async def _validate_pairing(self):
            nonlocal stage
            stage = "RemotePairing 配对验证"
            return await super()._validate_pairing()

        async def _pair(self):
            nonlocal stage
            stage = "RemotePairing 请求信任"
            if (self.handshake_info.get("deviceOptions", {}).get("allowsPairSetup") is False
                    or self.remote_identifier == MANUAL_UDID):
                raise NotPairedError("该设备不支持通过此地址首次配对，请插 USB 后点「转无线」")
            peer_id = self.handshake_info.get("peerDeviceInfo", {}).get("identifier")
            if udid != MANUAL_UDID and peer_id and peer_id != udid:
                raise NotPairedError("填写的 IP 不属于所选 iPhone")
            return await super()._pair()

    service: Any = None

    async def open_service():
        nonlocal stage
        candidate = StagedService(udid, host, port, connect_timeout=6.0)
        try:
            try:
                await candidate.connect(autopair=autopair)
            except RemotePairingCompletedError:
                # 设备确认信任后会断开这条连接，按新记录重连一次。
                await candidate.close()
                stage = "TCP 建连"
                candidate = StagedService(udid, host, port, connect_timeout=6.0)
                await candidate.connect(autopair=False)
            if autopair and not hasattr(candidate, "client_cip"):
                raise NotPairedError("无线配对未通过验证")
            writer = getattr(candidate, "_writer", None)
            _set_tcp_nodelay(writer.get_extra_info("socket") if writer is not None else None)
        except BaseException:
            with contextlib.suppress(Exception):
                await candidate.close()
            raise
        return candidate

    async def remote_provider():
        nonlocal service, stage
        service = await open_service()
        stage = "建立 TCP/RSD 隧道"
        return userspace_tunnel.TunnelProvider(service)

    tunnel = userspace_tunnel.UserspaceRsdTunnel(provider_factory=remote_provider)
    try:
        async with asyncio.timeout(timeout):
            rsd = await tunnel.aopen()
            if autopair and udid != MANUAL_UDID and rsd.udid != udid:
                raise NotPairedError("填写的 IP 不属于所选 iPhone")
            if (adopt_record or udid == MANUAL_UDID) and rsd.udid != service.remote_identifier:
                # 握手标识可能不同于设备列表和后续重连使用的真实 UDID。
                name = pmd_pair_records.get_remote_pairing_record_filename(rsd.udid)
                service.pair_record_path.replace(_PMD_HOME / f"{name}.plist")
            return rsd, tunnel
    except (OSError, ConnectionTerminatedError, asyncio.IncompleteReadError, NotPairedError, PairingError) as exc:
        with contextlib.suppress(Exception):
            await tunnel.aclose()
        if service is not None:
            with contextlib.suppress(Exception):
                await service.close()
        raise OSError(f"{stage}失败（{host}:{port}）：{str(exc) or type(exc).__name__}") from exc
    except BaseException:
        with contextlib.suppress(Exception):
            await tunnel.aclose()
        if service is not None:
            with contextlib.suppress(Exception):
                await service.close()
        raise


async def _open_remote_tunnel(udid: str, pinned_address: str = "", *, explicit_host: bool = False):
    record = None if udid == MANUAL_UDID else pmd_pair_records.get_local_pairing_record(
        pmd_pair_records.get_remote_pairing_record_filename(udid), _PMD_HOME
    )
    irk = (record or {}).get(tunnel_service.PEER_ALT_IRK_KEY)
    can_pair = explicit_host and bool(pinned_address)
    if not record and not pinned_address:
        raise UserspaceTunnelUnavailableError("无可用的无线配对记录，请插线后点「转无线」")
    can_browse = not explicit_host and isinstance(irk, bytes) and len(irk) == 16
    if not can_browse and not pinned_address:
        raise UserspaceTunnelUnavailableError("无线记录缺少发现密钥，请手填地址或通过 USB 重新配对")

    loop = asyncio.get_running_loop()
    deadline = loop.time() + _TUNNEL_WINDOW
    # PMD 11.58 的 listener TCP 是同步连接，外层 asyncio.timeout 无法中断它。
    original_connect = tunnel_service.create_connection
    tunnel_service.create_connection = partial(original_connect, timeout=2.5)
    attempted: list[str] = []
    failures: dict[str, str] = {}
    answers = 0
    def _remember(result, host: str, port: int):
        rsd, _ = result
        target_udid = getattr(rsd, "udid", "") or udid
        if target_udid and target_udid != MANUAL_UDID and host:
            _emit({"type": "wireless-address", "udid": target_udid, "host": host, "port": port})
        return result

    try:
        for host, port in _pinned_endpoints(pinned_address):
            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            attempted.append(f"{host}:{port}")
            if can_pair and udid == MANUAL_UDID:
                # iPhone 的握手不一定带设备号，只在填写的地址验证本地配对记录。
                for candidate in pmd_pair_records.iter_remote_paired_identifiers():
                    if candidate == MANUAL_UDID:
                        continue
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        break
                    try:
                        return _remember(
                            await _attempt_remote_endpoint(
                                candidate, host, port, min(6.0, remaining), adopt_record=True,
                            ),
                            host,
                            port,
                        )
                    except OSError as exc:
                        if str(exc).startswith("TCP 建连失败"):
                            failures[f"{host}:{port}"] = str(exc)
                            break
                if f"{host}:{port}" in failures:
                    continue
            # 首次无线配对要等用户在手机上点「信任」，给足等待时间。
            budget = 45.0 if can_pair else min(6.0, remaining)
            try:
                return _remember(
                    await _attempt_remote_endpoint(
                        udid, host, port, budget, autopair=can_pair,
                    ),
                    host,
                    port,
                )
            except OSError as exc:
                failures[f"{host}:{port}"] = str(exc)
        while can_browse and loop.time() < deadline:
            started = loop.time()
            endpoints = {}
            seen = 0
            window = max(1.0, min(_BROWSE_WINDOW, deadline - started))
            for answer in await browse_remotepairing(timeout=window):
                seen += 1
                if tunnel_service._match_remote_pair_record(answer, {udid: irk}) == udid:
                    endpoints.update(dict.fromkeys((host, answer.port) for host in _remote_addresses(answer)))
            answers = max(answers, seen)
            for host, port in endpoints:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                endpoint = f"{host}:{port}"
                if endpoint not in attempted:
                    attempted.append(endpoint)
                try:
                    return _remember(
                        await _attempt_remote_endpoint(udid, host, port, min(6.0, remaining)),
                        host,
                        port,
                    )
                except OSError as exc:
                    failures[endpoint] = str(exc)
            # 浏览立即返回但没有答案时退出，避免空转。
            if not endpoints and loop.time() - started < 0.5:
                await asyncio.sleep(0.5)
    finally:
        tunnel_service.create_connection = original_connect

    if not attempted:
        if pinned_address:
            raise DeviceNotFoundError(
                udid, f"配置的无线地址 {pinned_address} 不可用，且无线网络上没有收到 RemotePairing 广播",
            )
        if not answers:
            raise DeviceNotFoundError(
                udid,
                "无线网络上没有收到任何 RemotePairing 广播（mDNS 查询无应答）："
                "确认 iPhone 与电脑在同一局域网、手机已解锁，电脑没开 VPN，防火墙没拦截组播。"
                "禁组播的校园网请在插件设置里填「iPhone 无线地址」按 IP 直连",
            )
        raise DeviceNotFoundError(
            udid,
            f"收到 {answers} 条无线广播但没有一条对得上本机配对记录：插线后点一次「转无线」重建配对",
        )
    advice = (
        "；请核对填写的 IP 地址，未配对时可通过 USB 点「转无线」"
        if explicit_host else
        "；若手机 IP 变了，插回 USB 连一次（或点「转无线」）即可自动更新" if pinned_address else ""
    )
    raise OSError(
        f"{'；'.join(list(failures.values())[:4]) or 'RemotePairing 连接超时'}"
        f"（{len(attempted)} 个地址均失败：{'、'.join(attempted[:4])}{advice}）"
    )


async def _open_rsd(
    udid: str, wireless: bool, pinned_address: str = "", *, explicit_host: bool = False,
) -> tuple[RemoteServiceDiscoveryService, Any, str]:
    """Open a userspace RSD tunnel over USB or RemotePairing Wi-Fi."""
    if not wireless:
        try:
            lockdown = await create_using_usbmux(serial=udid, autopair=False)
        except PasswordRequiredError as exc:
            raise RuntimeError("请先解锁 iPhone，再点击连接") from exc
        except NotPairedError as exc:
            raise RuntimeError("尚未信任此电脑：请解锁 iPhone，在弹窗中点击「信任」并输入锁屏密码") from exc

        try:
            await _ensure_usb_pairing(lockdown)
            dev_mode = await lockdown.get_developer_mode_status()
            if not dev_mode:
                with contextlib.suppress(Exception):
                    await AmfiService(lockdown).reveal_developer_mode_option_in_ui()
                raise RuntimeError(
                    "iPhone 尚未开启开发者模式：请打开手机「设置 → 隐私与安全性 → 开发者模式」并重启确认"
                )
            device_name = lockdown.short_info.get("DeviceName") or "iPhone"
        finally:
            await lockdown.close()

        tunnel = userspace_tunnel.UserspaceRsdTunnel(
            serial=udid, remotepairing_fallback=True, remotepairing=False
        )
        rsd = await tunnel.aopen()
        return rsd, tunnel, device_name

    try:
        rsd, tunnel = await _open_remote_tunnel(udid, pinned_address, explicit_host=explicit_host)
        return rsd, tunnel, "iPhone (Wi-Fi)"
    except (UserspaceTunnelUnavailableError, DeviceNotFoundError, OSError) as remote_error:
        if explicit_host or udid == MANUAL_UDID:
            raise RuntimeError(f"无线连接失败：{remote_error}") from remote_error
        # Apple Devices can also publish a trusted Wi-Fi device through usbmux.
        # Explicitly require Network here: plugged-in USB must never pass a Wi-Fi test.
        async def network_provider():
            lockdown = await create_using_usbmux(serial=udid, autopair=False, connection_type="Network")
            try:
                if not lockdown.paired:
                    raise NotPairedError("Apple Devices 未建立受信任的 Wi-Fi 会话")
                proxy = await tunnel_service.CoreDeviceTunnelProxy.create(lockdown)
                return userspace_tunnel.TunnelProvider(proxy, lockdown)
            except BaseException:
                await lockdown.close()
                raise

        try:
            tunnel = userspace_tunnel.UserspaceRsdTunnel(provider_factory=network_provider)
            rsd = await tunnel.aopen()
            return rsd, tunnel, "iPhone (Wi-Fi)"
        except Exception as network_error:
            raise RuntimeError(
                f"无线连接失败。请确认 iPhone 已解锁、与电脑处于同一局域网。"
                f"RemotePairing：{remote_error}；Apple Devices Wi-Fi：{network_error}"
            ) from network_error


async def _ensure_ddi_mounted(rsd: RemoteServiceDiscoveryService) -> None:
    services = rsd.peer_info.get("Services", {})
    if DisplayService.SERVICE_NAME in services:
        return
    _emit({"type": "stage", "message": "正在挂载 iOS 开发者镜像（首次或重启后需数秒）…"})
    try:
        await auto_mount(rsd)
    except Exception as exc:
        # On slow networks cryptexd can finish mounting right around the 60s mark;
        # callers re-open the RSD tunnel afterwards to refresh the service table.
        logging.getLogger(__name__).warning("auto_mount raised %s; will re-check services", exc)


def _frame_src_ipv4(frame: bytes) -> Optional[str]:
    """以太网帧里 IPv4 包的源地址；非 IPv4 或帧太短返回 None。"""
    if len(frame) < 34 or struct.unpack("!H", frame[12:14])[0] != 0x0800:
        return None
    payload = frame[14:]
    if len(payload) < 20 or (payload[0] >> 4) != 4:
        return None
    return socket.inet_ntoa(payload[12:16])


def _local_ipv4s() -> set[str]:
    """本机所有 IPv4 地址：学习手机地址时把它们从候选里剔除。"""
    with contextlib.suppress(Exception):
        import ifaddr
        return {addr.ip for adapter in ifaddr.get_adapters() for addr in adapter.ips if addr.is_IPv4}
    return set()


def _local_ipv4_networks() -> list:
    """本机各接口的 IPv4 网段：直连的手机地址必须落在其中之一。

    手机开热点时是路由器，bridge 接口上出站包混着它转发的流量，源地址是远端
    服务器；只有与本机同网段的源才可能是手机自己的地址。
    """
    networks = []
    with contextlib.suppress(Exception):
        import ifaddr
        for adapter in ifaddr.get_adapters():
            for addr in adapter.ips:
                if addr.is_IPv4:
                    networks.append(ipaddress.ip_network(f"{addr.ip}/{addr.network_prefix}", strict=False))
    return networks


def _dominant_wireless_candidates(src_counts: dict[str, int], exclude: set[str]) -> list[str]:
    """按出现次数降序给出可用的源地址候选，剔除本机/环回/链路本地。"""
    def usable(ip: str) -> bool:
        return ip not in exclude and not ip.startswith(("127.", "0.", "169.254."))

    return [ip for ip, _ in sorted(src_counts.items(), key=lambda item: -item[1]) if usable(ip)]


async def _screen_is_active(rsd) -> bool:
    """主屏背光是否亮着。判断不出来时按「亮着」处理——宁可多重建一次也别永久卡死。"""
    try:
        from pymobiledevice3.remote.core_device.device_info import DeviceInfoService
        service = DeviceInfoService(rsd)
        await service.connect()
        try:
            info = await service.get_display_info()
        finally:
            with contextlib.suppress(Exception):
                await service.close()
        for display in (info.get("current") or {}).get("displays", []):
            if display.get("external"):
                continue
            return str(display.get("backlightState", "")).lower() not in ("off", "sleep")
    except Exception:
        return True
    return True


async def _learn_wireless_address(lockdown, seconds: float = 6.0) -> Optional[tuple[str, int]]:
    """通过手机 Wi-Fi 出站包学习地址；是否可认证由独立的无线验证决定。"""
    from pymobiledevice3.services.pcapd import PcapdService

    counts: Counter[str] = Counter()
    try:
        async with PcapdService(lockdown) as pcap:
            # 个人热点模式下手机流量走 bridge/ap 接口，不在 en 上，抓全部接口再自己筛。
            stream = pcap.watch()

            async def pump():
                async for packet in stream:
                    frame = bytes(packet.data)
                    src = _frame_src_ipv4(frame)
                    # 出站包才算手机地址；接收包源地址是服务器，蜂窝接口的源也不是 Wi-Fi 地址。
                    if (
                        src
                        and packet.io == 1
                        and getattr(packet, "interface_name", "en") in ("en", "bridge", "ap")
                    ):
                        counts[src] += 1

            try:
                await asyncio.wait_for(pump(), timeout=seconds)
            except asyncio.TimeoutError:
                pass
            finally:
                with contextlib.suppress(Exception):
                    await stream.aclose()
    except Exception:
        return None
    exclude = _local_ipv4s() | {"0.0.0.0"}
    networks = _local_ipv4_networks()
    # 转发的流量源是远端服务器；只有与本机同网段的源才可能是手机自己的地址。
    candidates = [
        ip for ip in _dominant_wireless_candidates(counts, exclude)
        if not networks or any(ipaddress.ip_address(ip) in net for net in networks)
    ]
    if candidates:
        return candidates[0], _REMOTE_PAIRING_PORT
    return None


async def _discover_wireless_address(udid: str) -> Optional[tuple[str, int]]:
    """用 mDNS 广播按配对记录匹配手机；热点和普通局域网用它兜底。

    校园网常禁组播导致这条路不通，所以只在抓包学不到地址时调用。
    """
    record = pmd_pair_records.get_local_pairing_record(
        pmd_pair_records.get_remote_pairing_record_filename(udid), _PMD_HOME
    )
    irk = (record or {}).get(tunnel_service.PEER_ALT_IRK_KEY)
    if not isinstance(irk, bytes) or len(irk) != 16:
        return None
    with contextlib.suppress(Exception):
        for answer in await browse_remotepairing(timeout=_BROWSE_WINDOW):
            if tunnel_service._match_remote_pair_record(answer, {udid: irk}) != udid:
                continue
            for host in _remote_addresses(answer):
                if ":" not in host:
                    return host, answer.port
    return None


async def _verify_wireless_address(udid: str, address: str) -> tuple[bool, str]:
    """只有无线认证及 RSD 均通过，才允许提示拔线。"""
    try:
        host, port = _pinned_endpoints(address)[0]
        rsd, tunnel = await _attempt_remote_endpoint(udid, host, port, 6.0)
        try:
            await rsd.close()
        finally:
            await tunnel.aclose()
        return True, ""
    except Exception as exc:
        return False, str(exc) or type(exc).__name__


async def cmd_pair_wireless(udid: str, host: str = "") -> int:
    try:
        lockdown = await create_using_usbmux(serial=udid, autopair=False, connection_type="USB")
    except Exception as exc:
        _emit({"type": "error", "message": f"需要通过 USB 连接并解锁的 iPhone 才能配置无线连接：{exc}"})
        return 1

    try:
        await _ensure_usb_pairing(lockdown)
        with contextlib.suppress(Exception):
            await lockdown.set_enable_wifi_connections(True)
        service = await RemotePairingLockdownService.create(lockdown)
        try:
            try:
                await service.connect(autopair=True)
            except RemotePairingCompletedError:
                await service.close()
                service = await RemotePairingLockdownService.create(lockdown)
                await service.connect(autopair=False)
            if not hasattr(service, "client_cip"):
                raise NotPairedError("USB RemotePairing 验证未通过，未建立无线配对")
        finally:
            await service.close()

        # Copy remote_<udid>.plist to ~/.pymobiledevice3 as well so all tools find it.
        real_home_pmd = Path(os.path.expanduser("~")) / ".pymobiledevice3"
        with contextlib.suppress(Exception):
            for rec in _PMD_HOME.glob("remote_*.plist"):
                real_home_pmd.mkdir(parents=True, exist_ok=True)
                dst = real_home_pmd / rec.name
                if dst != rec:
                    shutil.copy2(rec, dst)

        _emit({"type": "stage", "message": "正在读取手机 Wi-Fi 地址（约 6 秒）…"})
        learned = await _learn_wireless_address(lockdown) or await _discover_wireless_address(udid)
        address = host.strip() or (learned[0] if learned else "")
        ready, error = await _verify_wireless_address(udid, address) if address else (False, "未读取到手机当前 Wi-Fi 地址")
        _emit({
            "type": "paired", "udid": udid, "serial": f"wifi:{udid}",
            "directReady": ready, "wirelessError": error,
            **({"wirelessHost": learned[0]} if learned else {}),
        })
        return 0
    except PasswordRequiredError:
        _emit({"type": "error", "message": "请解锁 iPhone，保持 USB 连接后再点「转无线」"})
        return 1
    except InvalidServiceError:
        try:
            await lockdown.set_enable_wifi_connections(True)
        except Exception as exc:
            _emit({"type": "error", "message": f"设备不支持 RemotePairing，且无法开启 Apple Devices Wi-Fi：{exc}"})
            return 1
        _emit({"type": "paired", "udid": udid, "serial": f"wifi:{udid}"})
        return 0
    except Exception as exc:
        _emit({"type": "error", "message": f"无线配对失败：{exc}"})
        return 1
    finally:
        await lockdown.close()


def _clean_message(text: str) -> str:
    """错误信息里可能带协议原始字节，去掉不可打印字符并截断，避免界面上出现乱码。"""
    cleaned = "".join(ch for ch in str(text) if ch.isprintable() or ch in " \n\t")
    return " ".join(cleaned.split())[:300] or "连接失败"


def _scroll_chunks(dx: int, dy: int) -> list[tuple[int, int]]:
    """把一次合并后的增量拆成 int8 范围内的若干段，超出的量不丢失。"""
    chunks = []
    while dx or dy:
        chunk_x = max(-127, min(127, dx))
        chunk_y = max(-127, min(127, dy))
        chunks.append((chunk_x, chunk_y))
        dx, dy = dx - chunk_x, dy - chunk_y
    return chunks


def _scroll_report(dx: int, dy: int, phase: int, momentum: int = 0) -> bytes:
    """21 字节 Scroll 报告：ID 7，阶段、增量、16.16 加速度与 48 位时间戳。"""
    timestamp = time.monotonic_ns() & ((1 << 48) - 1)
    return (
        bytes([7, phase, momentum]) + struct.pack("<bb", dx, dy)
        + struct.pack("<ii", dx * 65536, dy * 65536)
        + timestamp.to_bytes(6, "little") + b"\x00\x00"
    )


def _is_allowed_origin(origin: Optional[str]) -> bool:
    """只放行本机回环页与 DSH Desktop 应用来源（dsh-app://app）。"""
    if not origin or origin == "null":
        return False
    try:
        parsed = urllib.parse.urlsplit(origin)
    except ValueError:
        return False
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme in ("http", "https") and host in ("127.0.0.1", "localhost", "::1"):
        return True
    if scheme == "dsh-app" and host == "app" and parsed.port is None and not parsed.username and not parsed.password:
        return True
    return False


class _ReplayReader:
    """在首行探测后把已读字节无缝交回上游 StreamReader。"""

    __slots__ = ("_inner", "_prefix")

    def __init__(self, inner: asyncio.StreamReader, prefix: bytes) -> None:
        self._inner = inner
        self._prefix = prefix

    async def readline(self) -> bytes:
        if self._prefix:
            idx = self._prefix.find(b"\n")
            if idx >= 0:
                line = self._prefix[: idx + 1]
                self._prefix = self._prefix[idx + 1 :]
                return line
            head, self._prefix = self._prefix, b""
            return head + await self._inner.readline()
        return await self._inner.readline()

    async def read(self, n: int = -1) -> bytes:
        if self._prefix:
            if n < 0:
                head, self._prefix = self._prefix, b""
                return head + await self._inner.read(n)
            chunk = self._prefix[:n]
            self._prefix = self._prefix[n:]
            if len(chunk) < n:
                chunk += await self._inner.read(n - len(chunk))
            return chunk
        return await self._inner.read(n)

    async def readexactly(self, n: int) -> bytes:
        if not self._prefix:
            return await self._inner.readexactly(n)
        if len(self._prefix) >= n:
            chunk = self._prefix[:n]
            self._prefix = self._prefix[n:]
            return chunk
        head, self._prefix = self._prefix, b""
        return head + await self._inner.readexactly(n - len(head))

    def __getattr__(self, name: str):
        return getattr(self._inner, name)


class _CorsWriter:
    """代理 StreamWriter：给每条 HTTP 响应头补 CORS（含 keep-alive 复用连接），
    允许浏览器跨端口直连本进程的流与控制接口；其余调用原样转发。"""

    __slots__ = ("_inner",)

    def __init__(self, inner: asyncio.StreamWriter) -> None:
        self._inner = inner

    def write(self, data: bytes) -> None:
        if data[:9] == b"HTTP/1.1 ":
            head, sep, rest = data.partition(b"\r\n\r\n")
            if sep:
                return self._inner.write(head + b"\r\nAccess-Control-Allow-Origin: *" + sep + rest)
        return self._inner.write(data)

    def __getattr__(self, name: str):
        return getattr(self._inner, name)


def _touch_op(body: bytes) -> str:
    try:
        return str(json.loads(body).get("type", ""))
    except Exception:
        return ""


class PickupDetector:
    """检测从屏幕朝上平放到拿起倾斜的变化，忽略绕竖直轴的旋转。"""

    def __init__(self):
        self.flat = False

    @staticmethod
    def _radians(measurement):
        if not isinstance(measurement, dict):
            return None
        value = measurement.get("value")
        unit = measurement.get("unit")
        if not isinstance(value, (float, int)) or not math.isfinite(value) or not isinstance(unit, dict):
            return None
        if unit.get("symbol") == "rad":
            return value
        if unit.get("symbol") in ("°", "deg"):
            return math.radians(value)
        return None

    def update(self, sample):
        if not isinstance(sample, dict):
            return False
        pitch = self._radians(sample.get("pitch"))
        roll = self._radians(sample.get("roll"))
        if pitch is None or roll is None:
            return False
        # 屏幕法向量在竖直方向的投影，与 yaw 无关。双阈值避免在边界反复触发。
        vertical = math.cos(pitch) * math.cos(roll)
        if vertical >= math.cos(math.radians(12)):
            self.flat = True
        elif self.flat and vertical <= math.cos(math.radians(28)):
            self.flat = False
            return True
        return False


class MirrorScreenStreamServer(ScreenStreamServer):
    _scroll_active = False
    _touch_down = False
    _touch_down_at = 0.0
    _MIN_TAP_HOLD_S = 0.025
    _scroll_end_handle = None
    # 键盘走独立 UHS 连接：点画面时只关这一条，触摸那条完全不受影响。
    _kb_uhs = None
    # 上一次的朝向（currentDeviceOrientation + currentDeviceNonFlatOrientation）；None 表示还没收到过。
    _orientation = None
    # 朝向监听任务：朝向变化时交还输入法。
    _motion_task = None
    # 上次确认 HID 链路健康的时刻（loop.time）；0 表示尚未探过。
    _hid_ok_at = 0.0
    # 后台探活任务：同一时间只跑一个。
    _hid_check = None
    _HID_KEEPALIVE_INTERVAL = 4.0

    async def _ensure_hid(self) -> None:
        had_link = self._uhs is not None and self._indigo is not None
        await super()._ensure_hid()
        if not had_link and self._uhs is not None:
            self._hid_ok_at = asyncio.get_running_loop().time()

    async def _hid_alive(self) -> bool:
        """一次真实 RPC 探活：HID 发送本身不等响应，死链必须靠请求-响应探出来。"""
        uhs = self._uhs
        if uhs is None:
            return True
        try:
            await asyncio.wait_for(uhs.list_connected_services(), 0.8)
            return True
        except Exception:
            return False

    async def _ensure_hid_ready(self) -> None:
        """链路闲置过久且保活未覆盖时先探活再发输入，死链当场重建。

        send_report 是发射后不管：写进断掉的连接不会抛错，只会静默丢报告，
        表现就是「画面正常但点击无效」。只有 list_connected_services 这种
        等响应的调用能探出死链。
        """
        if self._uhs is None:
            return
        loop = asyncio.get_running_loop()
        if loop.time() - self._hid_ok_at < self._HID_KEEPALIVE_INTERVAL + 1.0:
            return
        if await self._hid_alive():
            self._hid_ok_at = loop.time()
            return
        logging.warning("hid link dead (ping failed), rebuilding")
        async with self._hid_lock:
            await self._reset_hid()

    async def _hid_keepalive_loop(self) -> None:
        """闲置期定期探活并预重建 HID 链路，避免久未点击回来首下卡住或丢点击。"""
        loop = asyncio.get_running_loop()
        while True:
            await asyncio.sleep(self._HID_KEEPALIVE_INTERVAL)
            if self._hid_check is not None and not self._hid_check.done():
                continue
            if self._uhs is None:
                if getattr(self, "_active_service", None) is not None:
                    with contextlib.suppress(Exception):
                        await self._ensure_hid()
                continue
            if loop.time() - self._hid_ok_at < self._HID_KEEPALIVE_INTERVAL:
                continue
            if await self._hid_alive():
                self._hid_ok_at = loop.time()
                continue
            logging.warning("hid link dead while idle, rebuilding")
            async with self._hid_lock:
                await self._reset_hid()
            with contextlib.suppress(Exception):
                await self._ensure_hid()

    async def _needs_key_retry_loop(self) -> None:
        """motion_idr 关闭时兜底补发丢包后的关键帧请求：单次卡住最多补 2 次，避免漏理 PLI 冻满 8 秒。"""
        loop = asyncio.get_running_loop()
        retries: dict[tuple[int, float], int] = {}
        while True:
            await asyncio.sleep(0.4)
            if self._active_service is None or self._rtcp_dest is None:
                retries.clear()
                continue
            now = loop.time()
            active_keys: set[tuple[int, float]] = set()
            need_retry = False
            for state in list(self._subscribers.values()):
                if not state.needs_key or state.reset_on_key:
                    continue
                key = (id(state), state.needs_key_since)
                active_keys.add(key)
                if now - state.needs_key_since < 0.8:
                    continue
                if retries.get(key, 0) < 2:
                    need_retry = True
            for key in list(retries):
                if key not in active_keys:
                    retries.pop(key, None)
            if need_retry and now - self._last_refresh_t >= 1.0:
                self._request_recovery_idr(reason="needs-key-retry")
                for key in active_keys:
                    if retries.get(key, 0) < 2:
                        retries[key] = retries.get(key, 0) + 1

    async def serve(self) -> None:
        tasks = [
            asyncio.create_task(self._hid_keepalive_loop()),
            asyncio.create_task(self._needs_key_retry_loop()),
        ]
        try:
            await super().serve()
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    def _hid_kick(self) -> None:
        """输入发出后顺手探活，链路死掉时在下一次输入前完成重建。

        探活放在发送之后，不给正常输入加延迟。
        """
        loop = asyncio.get_running_loop()
        if loop.time() - self._hid_ok_at < 2.0:
            return
        if self._hid_check is not None and not self._hid_check.done():
            return
        self._hid_check = asyncio.create_task(self._hid_verify())

    async def _hid_verify(self) -> None:
        uhs = self._uhs
        if uhs is None:
            return
        try:
            await asyncio.wait_for(uhs.list_connected_services(), 1.0)
            self._hid_ok_at = asyncio.get_running_loop().time()
            return
        except Exception:
            pass
        logging.warning("hid link dead (ping failed), rebuilding")
        async with self._hid_lock:
            await self._reset_hid()

    def _refuse_request(self, headers):
        """桌面端页面与 sidecar 同机不同端口，跨源读取会被上游的同源检查拦下。

        上游规则只放行 Origin 与 Host 完全相同的请求（防 DNS rebinding）。
        这里额外放行回环来源与 DSH Desktop 应用来源（dsh-app://app），让 DSH 页面
        能直连视频流；其余来源、以及设置密码时的凭据校验，全部沿用上游行为。
        """
        origin = headers.get("origin")
        if _is_allowed_origin(origin):
            return super()._refuse_request({**headers, "origin": None})
        return super()._refuse_request(headers)

    async def _handle_http(self, reader, writer) -> None:
        _set_tcp_nodelay(writer.get_extra_info("socket"))
        if not hasattr(reader, "readline"):
            await super()._handle_http(reader, _CorsWriter(writer))
            return
        first_line = await reader.readline()
        if not first_line:
            writer.close()
            return
        if first_line.startswith(b"OPTIONS "):
            headers: dict[str, str] = {}
            while True:
                line = await reader.readline()
                if line in (b"\r\n", b""):
                    break
                try:
                    name, _, value = line.decode("latin-1").partition(":")
                    headers[name.strip().lower()] = value.strip()
                except UnicodeDecodeError:
                    pass
            refusal = self._refuse_request(headers)
            if refusal is not None:
                writer.write(refusal)
                await writer.drain()
                writer.close()
                return
            extra = (
                b"Access-Control-Allow-Private-Network: true\r\n"
                if headers.get("access-control-request-private-network", "").lower() == "true"
                else b""
            )
            writer.write(
                b"HTTP/1.1 204 No Content\r\n"
                b"Access-Control-Allow-Origin: *\r\n"
                b"Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                b"Access-Control-Allow-Headers: content-type\r\n"
                + extra
                + b"Content-Length: 0\r\n"
                b"Connection: close\r\n\r\n"
            )
            await writer.drain()
            writer.close()
            return
        if first_line.startswith(b"POST /audio-restart"):
            headers = {}
            while True:
                line = await reader.readline()
                if line in (b"\r\n", b""):
                    break
                try:
                    name, _, value = line.decode("latin-1").partition(":")
                    headers[name.strip().lower()] = value.strip()
                except UnicodeDecodeError:
                    pass
            refusal = self._refuse_request(headers)
            if refusal is not None:
                writer.write(refusal)
                await writer.drain()
                writer.close()
                return
            await self._read_body(reader, headers)
            try:
                await asyncio.wait_for(self._restart_audio_stream(), timeout=8.0)
                status = b"200 OK"
                resp_body = b'{"ok":true}'
            except Exception as exc:
                logging.warning("manual audio stream restart failed: %s", exc)
                status = b"503 Service Unavailable"
                resp_body = json.dumps({"ok": False, "error": str(exc) or type(exc).__name__}).encode()
            writer.write(
                b"HTTP/1.1 " + status + b"\r\n"
                b"Access-Control-Allow-Origin: *\r\n"
                b"Content-Type: application/json\r\n"
                b"Cache-Control: no-store\r\n"
                b"Content-Length: " + str(len(resp_body)).encode() + b"\r\n"
                b"Connection: close\r\n\r\n" + resp_body
            )
            await writer.drain()
            writer.close()
            return
        await super()._handle_http(_ReplayReader(reader, first_line), _CorsWriter(writer))

    async def _audio_rtcp_send_loop(self, transport) -> None:
        """发送音频 RTCP RR 保活：单次 UDP 失败不退出循环，避免 20s 后设备回收音频会话。"""
        while self._audio_sock is transport:
            await asyncio.sleep(1.0)
            if self._audio_sock is not transport or self._audio_rtcp_dest is None:
                continue
            packet = (
                pmd_screen_stream.rtcp_receiver_report(
                    self._audio_local_ssrc, self._audio_remote_ssrc, self._audio_rtp_highest_seq
                )
                + pmd_screen_stream.rtcp_sdes(self._audio_local_ssrc)
            )
            try:
                await transport.sendto(packet, *self._audio_rtcp_dest)
            except OSError as exc:
                logging.debug("audio RTCP send failed (%s); keeping loop alive", exc)

    async def _restart_audio_stream(self) -> None:
        """手动重建设备侧音频流：不中断视频流，也不断开现有 /audio.bin 订阅连接。"""
        async with self._audio_lock:
            await self._stop_audio_stream()
        await self._ensure_audio_stream()

    async def _audio_udp_recv(self, transport) -> None:
        try:
            await super()._audio_udp_recv(transport)
        finally:
            # 接收任务在流仍活跃时意外退出：发空块唤醒 /audio.bin 订阅端重连重建。
            if self._audio_sock is transport:
                for q in list(self._audio_subscribers.keys()):
                    if q.full():
                        with contextlib.suppress(asyncio.QueueEmpty):
                            q.get_nowait()
                    with contextlib.suppress(asyncio.QueueFull):
                        q.put_nowait(b"")

    async def _ensure_keyboard(self) -> None:
        """在独立连接上注册宿主虚拟键盘。

        按键逐键交给手机输入法处理：拼音在手机上组字、候选条显示在手机上，
        用电脑键盘的数字/空格/回车选字；软键盘由外接键盘规则收起。
        注册在独立连接上，注销时只关这一条。
        """
        self._start_orientation_watch()
        if self._kb_service_id is not None:
            return
        async with self._hid_lock:
            if self._kb_service_id is not None:
                return
            if self._kb_uhs is None:
                uhs = hs.UniversalHIDServiceService(self._rsd)
                await uhs.connect()
                self._kb_uhs = uhs
            self._kb_service_id = await self._kb_uhs.create_keyboard_service()

    async def _detach_keyboard(self) -> None:
        """注销宿主键盘，把软键盘还给手机。

        关闭键盘连接即注销键盘；键盘消失后 iOS 把软键盘还给当前输入框。
        触摸走另一条连接，不受影响。关闭后预连下一条连接，省掉下次打字的握手。
        """
        if self._kb_service_id is None:
            return
        async with self._hid_lock:
            if self._kb_service_id is None:
                return
            self._kb_service_id = None
            uhs, self._kb_uhs = self._kb_uhs, None
        if uhs is not None:
            with contextlib.suppress(Exception):
                await uhs.close()
        asyncio.create_task(self._warm_keyboard_link())

    async def _warm_keyboard_link(self) -> None:
        """后台先连好键盘用的 UHS 连接（不注册键盘），缩短下一次打字的首键延迟。"""
        try:
            async with self._hid_lock:
                if self._kb_uhs is not None or self._kb_service_id is not None:
                    return
                uhs = hs.UniversalHIDServiceService(self._rsd)
                await uhs.connect()
                self._kb_uhs = uhs
        except Exception:
            logging.debug("keyboard link warm-up failed", exc_info=True)

    async def _reset_hid(self) -> None:
        """重建 HID 连接。

        网络抖动会掐断这条连接，而 _ensure_hid 只在字段为空时重连；
        不主动清空就会让之后的点击、滚轮全部静默失败，直到整场重连。
        """
        uhs, self._uhs = self._uhs, None
        indigo, self._indigo = self._indigo, None
        self._touch_service_id = None
        self._scroll_active = False
        self._touch_down = False
        self._touch_down_at = 0.0
        self._hid_ok_at = 0.0
        scroll_end = getattr(self, "_scroll_end_handle", None)
        if scroll_end is not None:
            scroll_end.cancel()
            self._scroll_end_handle = None
        for service in (uhs, indigo):
            if service is not None:
                with contextlib.suppress(Exception):
                    await service.close()

    async def _handle_touch(self, body: bytes) -> tuple[int, bytes]:
        op = _touch_op(body)
        was_down = self._touch_down
        # 拖动中合并队列里连续积压的 contact 坐标，只发最新点，不丢起手和抬手。
        if was_down and op == "contact":
            queue = getattr(self, "_hid_queue", None)
            buf = getattr(queue, "_queue", None)
            while buf and buf[0][0] == "/touch" and _touch_op(buf[0][1]) == "contact":
                body = queue.get_nowait()[1]
        if not was_down and op != "release":
            # 新触摸起手前先收口活跃的滚轮手势，避免 Trackpad 态悬空拦截 SpringBoard 主屏点击。
            if self._scroll_active:
                scroll_end = getattr(self, "_scroll_end_handle", None)
                if scroll_end is not None:
                    scroll_end.cancel()
                    self._scroll_end_handle = None
                await self._close_scroll_gesture()
            await self._ensure_hid_ready()
        if op == "release" and was_down and self._touch_down_at > 0.0:
            # 防止探活或队列解堵导致 contact 与 release 微秒级背靠背发出被主界面当抖动滤掉。
            elapsed = asyncio.get_running_loop().time() - self._touch_down_at
            if elapsed < self._MIN_TAP_HOLD_S:
                await asyncio.sleep(self._MIN_TAP_HOLD_S - elapsed)
        try:
            result = await super()._handle_touch(body)
        except Exception:
            logging.info("touch send failed, rebuilding HID link", exc_info=True)
            async with self._hid_lock:
                await self._reset_hid()
            result = await super()._handle_touch(body)
        if op == "contact":
            self._touch_down = True
            if not was_down:
                self._touch_down_at = asyncio.get_running_loop().time()
        elif op in ("release", "tap"):
            self._touch_down = False
            self._touch_down_at = 0.0
        # 发送后探活：死链在下一次输入到达前完成重建。
        self._hid_kick()
        return result

    async def _send_scroll(self, scroll: dict[str, Any]) -> None:
        # 客户端 dy 为「向上为正」（scrcpy 习惯），设备 HID 增量方向与之相反，
        # 因此取反；一格滚轮（客户端 1 单位）放大约 36 个设备增量。
        scale = 36
        dx = -max(-127, min(127, round(float(scroll.get("dx", 0)) * scale)))
        dy = -max(-127, min(127, round(float(scroll.get("dy", 0)) * scale)))
        if dx == 0 and dy == 0:
            return
        pointer = build_digitizer_report(
            round(float(scroll.get("x", 0.5)) * 65536),
            round(float(scroll.get("y", 0.5)) * 65536),
        )
        had_link = self._uhs is not None
        await self._ensure_hid_ready()
        await self._ensure_hid()
        # 链路是这次调用里新建的：上一个手势的 ended 到不了设备，
        # 必须从 mayBegin+began 重新开始，不能接着发 changed。
        if not had_link:
            self._scroll_active = False
        service = DIGITIZER_SURFACE_TOUCHSCREEN_GESTURE
        # 持续手势：首个增量走 mayBegin+began，后续增量走 changed，停止 120ms 后发 ended；
        # 不发 momentum，滚轮停下即停住。
        phase = 0x02 if self._scroll_active else 0x01
        reports = [pointer] if self._scroll_active else [
            pointer,
            _scroll_report(0, 0, 0x80),
        ]
        for index, (chunk_x, chunk_y) in enumerate(_scroll_chunks(dx, dy)):
            reports.append(_scroll_report(chunk_x, chunk_y, 0x02 if index else phase))
        try:
            async with self._hid_lock:
                for report in reports:
                    await self._uhs.send_report(service, report)
                self._scroll_active = True
        except Exception:
            logging.info("scroll send failed, rebuilding HID link", exc_info=True)
            async with self._hid_lock:
                await self._reset_hid()
            raise
        self._hid_kick()
        self._schedule_scroll_end()

    def _schedule_scroll_end(self) -> None:
        if self._scroll_end_handle is not None:
            self._scroll_end_handle.cancel()
        loop = asyncio.get_running_loop()
        self._scroll_end_handle = loop.call_later(0.12, self._scroll_end)

    def _scroll_end(self) -> None:
        self._scroll_end_handle = None
        queue = getattr(self, "_hid_queue", None)
        if queue is not None:
            queue.put_nowait(("/key", b'{"scroll_end":true}'))
        else:
            asyncio.create_task(self._close_scroll_gesture())

    async def _close_scroll_gesture(self) -> None:
        """收口滚动手势。

        链路已经断开时也必须清掉 _scroll_active：残留的 active 会让之后每次
        滚动都只发 changed、不再发 mayBegin+began，设备侧没有进行中的手势，
        滚轮就彻底失效，直到重连把 HID 会话整个拆掉。
        """
        async with self._hid_lock:
            uhs = self._uhs
            if not self._scroll_active:
                return
            self._scroll_active = False
            if uhs is None:
                return
            try:
                await uhs.send_report(
                    DIGITIZER_SURFACE_TOUCHSCREEN_GESTURE, _scroll_report(0, 0, 0x04)
                )
            except Exception:
                logging.debug("scroll end failed", exc_info=True)

    def _start_orientation_watch(self) -> None:
        if self._motion_task is None or self._motion_task.done():
            self._motion_task = asyncio.create_task(self._watch_orientation())

    async def _watch_orientation(self) -> None:
        """优先用 CoreDevice 空间姿态流识别真实拿起，不支持时回退到 displayinfoupdates。"""
        detector = PickupDetector()
        while True:
            try:
                async with DeviceInfoService(self._rsd) as service:
                    has_spatial = (
                        hasattr(service, "get_motion_capabilities")
                        and hasattr(service, "spatial_orientation_updates")
                    )
                    use_spatial = False
                    if has_spatial:
                        try:
                            capabilities = await service.get_motion_capabilities()
                            use_spatial = bool(
                                isinstance(capabilities, dict) and capabilities.get("spatialOrientation")
                            )
                        except (OSError, asyncio.TimeoutError, ConnectionError):
                            raise
                        except Exception:
                            logging.debug("motion capabilities unavailable, falling back", exc_info=True)
                            use_spatial = False
                    if use_spatial:
                        async for sample in service.spatial_orientation_updates(
                            change_threshold=3.0, update_interval=0.1
                        ):
                            if detector.update(sample):
                                await self._release_after_input()
                                return
                    else:
                        self._orientation = None
                        async for element in service.display_info_updates():
                            orientation = (element or {}).get("orientation")
                            if isinstance(orientation, dict) and self._on_orientation(orientation):
                                await self._release_after_input()
                                return
                        return
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.debug("spatial orientation stream interrupted", exc_info=True)
            # 仅重连中断的订阅；等待本身不会触发键盘切换。
            await asyncio.sleep(1)

    def _input_lock(self) -> asyncio.Lock:
        # 保证一次组合键及其松键报告都在交还前发完。
        if not hasattr(self, "_keyboard_input_lock"):
            self._keyboard_input_lock = asyncio.Lock()
        return self._keyboard_input_lock

    async def _release_after_input(self) -> None:
        async with self._input_lock():
            await self._detach_keyboard()
            if self._motion_task is asyncio.current_task():
                self._motion_task = None

    def _on_orientation(self, orientation: dict[str, Any]) -> bool:
        """记录朝向；返回 True 表示朝向变了（手机被拿起或转动过）。"""
        current = orientation.get("currentDeviceOrientation")
        if not isinstance(current, str):
            return False
        # 两个字段一起比较：平放时 currentDeviceOrientation 恒为 faceUp，
        # nonFlat 反映桌面上的转动。
        state = (current, orientation.get("currentDeviceNonFlatOrientation"))
        previous = self._orientation
        self._orientation = state
        return previous is not None and previous != state

    async def _stop_hid(self) -> None:
        self._scroll_active = False
        self._touch_down = False
        self._touch_down_at = 0.0
        self._hid_ok_at = 0.0
        if self._motion_task is not None:
            task, self._motion_task = self._motion_task, None
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if self._scroll_end_handle is not None:
            self._scroll_end_handle.cancel()
            self._scroll_end_handle = None
        # 一并关掉键盘连接，避免设备上残留已注册的键盘。
        async with self._hid_lock:
            self._kb_service_id = None
            kb_uhs, self._kb_uhs = self._kb_uhs, None
        if kb_uhs is not None:
            with contextlib.suppress(Exception):
                await kb_uhs.close()
        await super()._stop_hid()

    async def _send_keyboard_report(self, usages: list[int]) -> None:
        await self._ensure_keyboard()
        if self._kb_uhs is None or self._kb_service_id is None:
            raise RuntimeError("keyboard unavailable")
        try:
            await self._kb_uhs.send_keyboard(self._kb_service_id, usages)
        except Exception:
            # 键盘连接同样可能被网络抖动掐断，重建一次再发。
            logging.info("keyboard send failed, rebuilding link", exc_info=True)
            await self._detach_keyboard()
            await self._ensure_keyboard()
            if self._kb_uhs is None or self._kb_service_id is None:
                raise RuntimeError("keyboard unavailable")
            await self._kb_uhs.send_keyboard(self._kb_service_id, usages)

    async def _send_keyboard_tap(self, usages: list[int]) -> None:
        if not usages:
            return
        mods = [usage for usage in usages if usage >= 0xE0]
        keys = [usage for usage in usages if usage < 0xE0]
        # 带修饰键按四段发送（修饰 → 修饰+键 → 键 → 抬起），避免修饰键粘滞。
        chord = bool(mods and keys)
        steps = [mods, list(usages), keys, []] if chord else [list(usages), []]
        gap = 0.010 if chord else 0.008
        pressed = False
        try:
            for index, step in enumerate(steps):
                await self._send_keyboard_report(step)
                pressed = bool(step)
                if index < len(steps) - 1:
                    await asyncio.sleep(gap)
        finally:
            if pressed and self._kb_uhs is not None and self._kb_service_id is not None:
                with contextlib.suppress(Exception):
                    await self._kb_uhs.send_keyboard(self._kb_service_id, [])

    async def _handle_key(self, body: bytes) -> tuple[int, bytes]:
        try:
            data = json.loads(body)
        except (TypeError, ValueError, json.JSONDecodeError) as exc:
            return 400, f"invalid key request: {exc}".encode()
        if not isinstance(data, dict):
            return 400, b"invalid key request: object expected"
        if data.get("scroll_end") is True:
            await self._close_scroll_gesture()
            return 200, b"ok"
        scroll = data.get("scroll")
        if isinstance(scroll, dict):
            await self._send_scroll(scroll)
            return 200, b"ok"
        if data.get("recents") is True:
            # App 切换器 = 连按两次 Home（Consumer 页 0x0C / 用法 0x40）。
            await self._ensure_hid()
            indigo = self._indigo
            for _ in range(2):
                await indigo.send_button(0x0C, 0x40, HID_BUTTON_STATE_DOWN)
                await asyncio.sleep(0.06)
                await indigo.send_button(0x0C, 0x40, HID_BUTTON_STATE_UP)
                await asyncio.sleep(0.12)
            return 200, b"ok"
        # 普通按键：支持单次原子按压（tap / taps）与原始状态快照（usages）。
        usages = []
        taps = data.get("taps")
        tap = data.get("tap")
        try:
            if taps is not None:
                parsed_taps = [[int(value) for value in item] for item in taps]
            elif tap is not None:
                parsed_taps = [[int(value) for value in tap]]
            else:
                parsed_taps = None
                usages = [int(value) for value in data.get("usages", [])]
        except (TypeError, ValueError) as exc:
            return 400, f"invalid key request: {exc}".encode()
        async with self._input_lock():
            return await self._send_input(parsed_taps, usages)

    async def _send_input(self, parsed_taps, usages) -> tuple[int, bytes]:
        try:
            if parsed_taps is not None:
                for index, item in enumerate(parsed_taps):
                    if not item:
                        continue
                    await self._send_keyboard_tap(item)
                    if index < len(parsed_taps) - 1:
                        await asyncio.sleep(0.006)
            elif usages or self._kb_service_id is not None:
                await self._send_keyboard_report(usages)
        except Exception:
            logging.warning("keyboard send failed", exc_info=True)
            return 503, b"keyboard unavailable"
        return 200, b"ok"


# 首帧起流后延后学习无线地址，避开开流和 HID 预热窗口。
_WIRELESS_LEARN_DELAY = 15.0


async def _learn_wireless_after_delay(udid: str, delay: float = _WIRELESS_LEARN_DELAY) -> None:
    """已无线配对的设备在 USB 会话稳定后再后台刷新 Wi-Fi 地址，避免首帧期 PcapdService 争抢资源。"""
    record = pmd_pair_records.get_local_pairing_record(
        pmd_pair_records.get_remote_pairing_record_filename(udid), _PMD_HOME
    )
    if not record:
        return
    await asyncio.sleep(delay)
    with contextlib.suppress(Exception):
        address_lockdown = await create_using_usbmux(serial=udid, autopair=False)
        try:
            learned = await _learn_wireless_address(address_lockdown) or await _discover_wireless_address(udid)
        finally:
            with contextlib.suppress(Exception):
                await address_lockdown.close()
        if learned:
            _emit({"type": "wireless-address", "udid": udid, "host": learned[0], "port": learned[1]})


async def cmd_serve(udid: str, port: int, wireless: bool, host: str = "", *, explicit_host: bool = False) -> int:
    stack_ctx = None
    rsd: Optional[RemoteServiceDiscoveryService] = None
    try:
        rsd, stack_ctx, device_name = await _open_rsd(udid, wireless, host, explicit_host=explicit_host)
        if wireless and udid == MANUAL_UDID:
            udid = rsd.udid
        if DisplayService.SERVICE_NAME not in rsd.peer_info.get("Services", {}):
            await _ensure_ddi_mounted(rsd)
            with contextlib.suppress(Exception):
                await rsd.close()
            if stack_ctx is not None:
                with contextlib.suppress(Exception):
                    await stack_ctx.aclose()
            rsd, stack_ctx, device_name = await _open_rsd(udid, wireless, host, explicit_host=explicit_host)

        version_str = str(rsd.product_version)
        major = int(version_str.split(".")[0]) if version_str and version_str[0].isdigit() else 0
        if major < 27:
            _emit({
                "type": "error",
                "message": f"当前设备系统为 iOS {version_str}，CoreDevice 实时画面流需要 iOS 27 及以上版本",
            })
            return 1

        server = MirrorScreenStreamServer(
            rsd,
            bind="127.0.0.1",
            http_port=port,
            audio_default_on=True,
            # 关闭 pmd 的 motion-IDR 周期关键帧：屏幕持续运动时这些关键帧会把设备编码器压停，
            # 画面随即冻结。分辨率收缩由前端的补偿逻辑恢复。
            motion_idr=False,
        )

        serve_task = asyncio.create_task(server.serve())
        deadline = asyncio.get_running_loop().time() + 28.0
        while not server._stream_ready.is_set():
            if serve_task.done():
                exc = serve_task.exception()
                raise exc if exc else RuntimeError("ScreenStreamServer 提前退出")
            if asyncio.get_running_loop().time() > deadline:
                raise RuntimeError("等待 iPhone 画面流就绪超时，请确认手机没有打开相机或通话")
            await asyncio.sleep(0.05)

        width, height = server._display_size or (1170, 2532)
        description = None
        if server._codec_string and server._vps_nal and server._sps_nal and server._pps_nal:
            hvcc = hevc_decoder_configuration_record(server._vps_nal, server._sps_nal, server._pps_nal)
            description = base64.b64encode(hvcc).decode()
        _emit({
            "type": "ready",
            "port": port,
            "udid": udid,
            "deviceName": device_name,
            "productVersion": version_str,
            "codec": server._codec_string,
            "description": description,
            "screen": {"width": width, "height": height, "rotation": server._display_rotation},
            "connection": "wifi" if wireless else "usb",
            "audio": _aac_eld_supported(),
        })
        # HID 与键盘连接预热放到就绪之后，不阻塞首帧；预热键盘连接不注册虚拟键盘，不影响手机软键盘。
        async def warm_hid() -> None:
            with contextlib.suppress(Exception):
                await server._ensure_hid()
            with contextlib.suppress(Exception):
                await server._warm_keyboard_link()

        hid_warm = asyncio.create_task(warm_hid())
        address_task = asyncio.create_task(_learn_wireless_after_delay(udid)) if not wireless else None

        if os.environ.get("PHONE_MIRROR_STDIN_QUIT") != "1" or sys.stdin is None:
            try:
                await serve_task
            finally:
                hid_warm.cancel()
                if address_task is not None:
                    address_task.cancel()
            return 0

        stop = asyncio.Event()
        stdin_task = asyncio.create_task(_watch_stdin(stop))
        stop_wait = asyncio.create_task(stop.wait())

        # pmd 自带停滞看门狗，但用完重启次数后会永久放弃，界面就停在最后一帧。
        # 这里把它升级成会话重启：退出进程，宿主按无线恢复逻辑重新建会话。
        async def watch_stream_stall() -> str:
            loop = asyncio.get_running_loop()
            limit = getattr(pmd_screen_stream, "_MAX_STALL_RESTARTS", 3)
            next_screen_check = 0.0
            while True:
                await asyncio.sleep(3)
                if server._active_service is None:
                    continue
                idle = loop.time() - getattr(server, "_last_good_au_t", loop.time())
                if idle < 12 or getattr(server, "_consecutive_restarts", 0) < limit:
                    continue
                if loop.time() < next_screen_check:
                    continue
                next_screen_check = loop.time() + 30
                screen_active = await _screen_is_active(server._rsd)
                if not screen_active:
                    continue
                # 判别：让编码器回一个 IDR。活着的编码器即使画面静止也会应答。
                with contextlib.suppress(Exception):
                    server._request_recovery_idr(reason="stall-watchdog")
                await asyncio.sleep(5)
                if loop.time() - getattr(server, "_last_good_au_t", 0.0) < 8:
                    continue
                return f"画面流停滞 {idle:.0f} 秒且自动重启无效，正在重连"

        stall_task = asyncio.create_task(watch_stream_stall())
        try:
            done, _ = await asyncio.wait(
                {serve_task, stop_wait, stall_task}, return_when=asyncio.FIRST_COMPLETED
            )
            if serve_task in done:
                exc = serve_task.exception()
                if exc:
                    raise exc
            if stall_task in done and not stop.is_set():
                raise RuntimeError(stall_task.result())
        finally:
            stall_task.cancel()
            hid_warm.cancel()
            if address_task is not None:
                address_task.cancel()
            stop_wait.cancel()
            stdin_task.cancel()
            serve_task.cancel()
            with contextlib.suppress(BaseException):
                await serve_task
        return 0
    except Exception as exc:
        _emit({"type": "error", "message": _clean_message(exc)})
        return 1
    finally:
        if rsd is not None:
            with contextlib.suppress(Exception):
                await rsd.close()
        if stack_ctx is not None:
            with contextlib.suppress(Exception):
                await stack_ctx.aclose()


def main() -> int:
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    parser = argparse.ArgumentParser(description="dsh-phone-mirror iOS bridge")
    sub = parser.add_subparsers(dest="command", required=True)

    serve_p = sub.add_parser("serve")
    serve_p.add_argument("--udid", required=True)
    serve_p.add_argument("--port", type=int, required=True)
    serve_p.add_argument("--wireless", action="store_true")
    serve_p.add_argument("--host", default="")
    serve_p.add_argument("--explicit-host", action="store_true")

    pair_p = sub.add_parser("pair-wireless")
    pair_p.add_argument("--udid", required=True)
    pair_p.add_argument("--host", default="")

    args = parser.parse_args()
    if args.command == "pair-wireless":
        return asyncio.run(cmd_pair_wireless(args.udid, args.host))
    return asyncio.run(cmd_serve(args.udid, args.port, args.wireless, args.host, explicit_host=args.explicit_host))


if __name__ == "__main__":
    raise SystemExit(main())
