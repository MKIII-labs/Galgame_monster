# -*- coding: utf-8 -*-
"""给 Electron 可执行文件写入版本信息与图标资源（发布打包用）。

启动器迁到 Electron 后独立出来，供 build_release.py 调用。
"""
import ctypes
import json
import os
import re
import struct
from ctypes import wintypes

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE_NAME = "Galgame_monster.exe"
EXE_PATCH_REV = "3"       # 版本信息 + 图标；改资源逻辑时递增，触发重做


def read_version():
    """版本唯一源：仓库根目录 version.json。"""
    try:
        with open(os.path.join(_ROOT, "version.json"), "r", encoding="utf-8") as f:
            v = str((json.load(f) or {}).get("version") or "").strip()
        if re.match(r"^\d+\.\d+\.\d+", v):
            return v
    except Exception:
        pass
    return "3.11.0"


def version4():
    """把版本号补成 exe 资源要求的四段版本（3.9.4 → 3.9.4.0）。"""
    parts = [p for p in read_version().split(".") if p.isdigit()]
    while len(parts) < 4:
        parts.append("0")
    return ".".join(parts[:4])


def version_info_bytes():
    """构造 VS_VERSIONINFO 资源：让任务管理器显示项目名而不是 Electron。"""

    def utf16(s):
        return str(s).encode("utf-16-le")

    def align4(b):
        return b + b"\x00" * ((4 - len(b) % 4) % 4)

    def node(key, value=b"", value_len=0, wtype=0, children=b""):
        head = struct.pack("<HHH", 0, value_len, wtype) + utf16(key) + b"\x00\x00"
        body = align4(head)
        if value:
            body += value
            body = align4(body)
        body += children
        body = align4(body)
        return struct.pack("<H", len(body)) + body[2:]

    def string(key, value):
        return node(key, utf16(value) + b"\x00\x00", len(str(value)) + 1, 1)

    strings = [
        ("CompanyName", "Galgame_monster"),
        ("FileDescription", "Galgame_monster"),
        ("FileVersion", version4()),
        ("InternalName", "Galgame_monster"),
        ("LegalCopyright", "Copyright (C) Galgame_monster"),
        ("OriginalFilename", EXE_NAME),
        ("ProductName", "Galgame_monster"),
        ("ProductVersion", version4()),
    ]
    table = node("040904B0", wtype=1,
                 children=b"".join(string(k, v) for k, v in strings))
    string_info = node("StringFileInfo", wtype=1, children=table)
    translation = node("Translation", struct.pack("<HH", 0x0409, 1200), 4, 0)
    var_info = node("VarFileInfo", wtype=1, children=translation)
    fixed = struct.pack(
        "<13I",
        0xFEEF04BD, 0x00010000, 0x00010000, 0x00000000,
        0x00010000, 0x00000000, 0x0000003F, 0x00000000,
        0x00040004, 0x00000001, 0x00000000, 0x00000000, 0x00000000,
    )
    return node("VS_VERSION_INFO", fixed, len(fixed), 0, string_info + var_info)


def ico_frames(path):
    """读 .ico 的每一帧：(宽, 高, 调色板数, planes, bpp, 图像字节)。"""
    try:
        with open(path, "rb") as f:
            blob = f.read()
        reserved, typ, count = struct.unpack_from("<HHH", blob, 0)
        if reserved != 0 or typ != 1 or count <= 0:
            return []
        frames = []
        for i in range(count):
            off = 6 + i * 16
            if off + 16 > len(blob):
                break
            w, h, cc, _res, planes, bpp, size, offset = struct.unpack_from(
                "<BBBBHHII", blob, off)
            if size <= 0 or offset + size > len(blob):
                continue
            frames.append((w, h, cc, planes, bpp, blob[offset:offset + size]))
        return frames
    except Exception as e:                  # noqa: BLE001  读不到图标就只写版本号
        print("read ico failed: %s" % e)
        return []


def patch_exe_metadata(path, ico_path):
    """写入版本信息与图标资源（RT_VERSION / RT_GROUP_ICON / RT_ICON）。"""
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    begin = k32.BeginUpdateResourceW
    begin.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
    begin.restype = wintypes.HANDLE
    update = k32.UpdateResourceW
    update.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                       wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
    update.restype = wintypes.BOOL
    end = k32.EndUpdateResourceW
    end.argtypes = [wintypes.HANDLE, wintypes.BOOL]
    end.restype = wintypes.BOOL

    frames = ico_frames(ico_path)
    group = b""
    if frames:
        group = struct.pack("<HHH", 0, 1, len(frames))
        for i, (w, h, cc, planes, bpp, image) in enumerate(frames, 1):
            group += struct.pack("<BBBBHHIH", w, h, cc, 0, planes, bpp,
                                 len(image), i)

    data = version_info_bytes()
    handle = begin(path, False)
    if not handle:
        raise OSError("BeginUpdateResource failed: %s" % ctypes.get_last_error())
    ok = update(handle, ctypes.c_void_p(16), ctypes.c_void_p(1), 0x0409,
                data, len(data))
    if ok and frames:
        try:
            for i, (_w, _h, _cc, _p, _b, image) in enumerate(frames, 1):
                if not update(handle, ctypes.c_void_p(3), ctypes.c_void_p(i),
                              0x0409, image, len(image)):
                    raise OSError("UpdateResource RT_ICON failed: %s"
                                  % ctypes.get_last_error())
            if not update(handle, ctypes.c_void_p(14), ctypes.c_void_p(1),
                          0x0409, group, len(group)):
                raise OSError("UpdateResource RT_GROUP_ICON failed: %s"
                              % ctypes.get_last_error())
        except Exception as e:              # noqa: BLE001  版本信息仍要提交
            print("exe icon patch failed: %s" % e)
    ended = end(handle, not ok)
    if not ok or not ended:
        raise OSError("UpdateResource failed: %s" % ctypes.get_last_error())
