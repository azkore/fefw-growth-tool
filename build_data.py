"""Extract the game data the growth tool needs into growth-data.json.

Usage: build_data.py <game dir containing romfs/> [output.json]

Offsets are the game's own record layout (Person.bin / Job.bin schemas, as read by
game_Unit_LevelUp, GameHr_6d5d00 and Unit::GetParamLimit in fefw-xp-decomp).
Stat arrays are in the game's order: HP, Str, Mag, Dex, Spd, Lck, Def, Res, Cha.
"""
import json
import struct
import sys
from pathlib import Path

import zstandard

KINDS = 9  # HP..Cha; the game's rows also hold sight and move after these


class DataFile:
    """The game's pointer-based data container (same reader as fortunes-weave-analysis)."""

    def __init__(self, path):
        self.data = path.read_bytes()
        size, payload, pointers, labels = struct.unpack_from("<4I", self.data)
        assert size == len(self.data)
        label_base = 32 + payload + pointers * 8
        string_base = label_base + labels * 8
        self.labels = {}
        for index in range(labels):
            offset, name = struct.unpack_from("<II", self.data, label_base + index * 8)
            self.labels[self.text(string_base + name)] = offset + 32

    def text(self, offset):
        return self.data[offset:self.data.index(0, offset)].decode("utf-8")

    def i16s(self, offset, count=KINDS):
        return list(struct.unpack_from(f"<{count}h", self.data, offset))

    def string_at(self, offset):
        pointer, = struct.unpack_from("<Q", self.data, offset)
        return self.text(pointer + 32) if pointer else None


def messages(path):
    data = zstandard.ZstdDecompressor().decompress(path.read_bytes())
    # Encoding byte 0 is UTF-8 in these files.
    assert data[:8] == b"MsgStdBn" and data[8:10] == b"\xff\xfe" and data[12] == 0
    sections, cursor = {}, 32
    for _ in range(struct.unpack_from("<H", data, 14)[0]):
        size, = struct.unpack_from("<I", data, cursor + 4)
        sections[data[cursor:cursor + 4]] = data[cursor + 16:cursor + 16 + size]
        cursor = (cursor + 16 + size + 15) & ~15
    labels, texts = sections[b"LBL1"], sections[b"TXT2"]
    out = {}
    for group in range(struct.unpack_from("<I", labels)[0]):
        count, cursor = struct.unpack_from("<II", labels, 4 + group * 8)
        for _ in range(count):
            size = labels[cursor]
            name = labels[cursor + 1:cursor + 1 + size].decode("utf-8")
            index, = struct.unpack_from("<I", labels, cursor + 1 + size)
            cursor += size + 5
            start, = struct.unpack_from("<I", texts, 4 + index * 4)
            out[name] = texts[start:texts.index(0, start)].decode("utf-8")
    return out


# The base class has no English message of its own; the game shows Commoner or Noble.
BASE_CLASS_NAMES = {"JID_無職": "Commoner / Noble"}


def fnv64(key):
    """Full 64-bit FNV-1, the id a save stores for a mount (RID_ string)."""
    h = 0xCBF29CE484222325
    for b in key.encode("utf-8"):
        h = ((h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF) ^ b
    return h


def id_hash(key):
    """The save's 32-bit id for a PID_/JID_ string: low half of 64-bit FNV-1."""
    h = 0xCBF29CE484222325
    for b in key.encode("utf-8"):
        h = ((h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF) ^ b
    return h & 0xFFFFFFFF


def build(root):
    data = root / "romfs/GameData"
    names = {**messages(root / "romfs/Msg/USen/Person.msbt.zst"), **messages(root / "romfs/Msg/USen/Job.msbt.zst")}
    persons, jobs = {}, {}
    person = DataFile(data / "Person.bin")
    growth = DataFile(data / "Growth.bin")
    # The class info panel selects the shared base class's label by Person +0x34.
    base_labels = {1: "MJID_Commoner", 2: "MJID_Aristocrat", 3: "MJID_God"}

    def plan(glid):
        # Personal class plan for the join auto-growth (GLID_ row in Growth.bin): the game's
        # builder 0x129f840 reads one class name per level from the list row at +0x28,
        # carrying the previous class over empty entries, for up to 80 levels.
        if not glid or glid not in growth.labels:
            return None
        row = struct.unpack_from("<Q", growth.data, growth.labels[glid] + 0x20)[0] + 32
        steps = []
        for index in range(80):
            name = growth.string_at(row + 0x28 + 8 * index)
            if name:
                steps.append([index + 1, str(id_hash("JID_" + name))])
        return steps
    for pid, p in person.labels.items():
        label = person.string_at(p + 0x20)
        # Only named characters: generic enemies and NPC variants share no English name.
        if not pid.startswith("PID_") or label not in names:
            continue
        persons[str(id_hash(pid))] = {
            "id": pid,
            "name": names[label],
            "baseClassName": names.get(base_labels.get(person.data[p + 0x34])),
            "job": person.string_at(p + 0x38),
            "base": person.i16s(p + 0x1C2),
            "growth": person.i16s(p + 0x21C),
            "limit": person.i16s(p + 0x232),
            "minGains": [person.data[p + 0x21A], person.data[p + 0x21B]],  # before / from part 3
            # Join level as Unit_6d8180 reads it: fixed (+0x1BA), else army level plus a signed
            # offset (+0x1BB, 0 = army level itself), never below the minimum (+0x1BC).
            "join": {"fixed": person.data[p + 0x1BA],
                     "offset": struct.unpack_from("<b", person.data, p + 0x1BB)[0],
                     "minimum": person.data[p + 0x1BC]},
            "plan": plan(person.string_at(p + 0x128)),
            # Key of the rider in a mount's bond list (Person +0x30).
            "index": person.data[p + 0x30],
            # Per-difficulty stat adjustments (Unit::GetParam adds row [unit grade]):
            # 3 rows of 11 s16 at +0x1D8 (stats, sight, move); grade = difficulty
            # Normal 0 / Hard 1 / Lunatic 2. Zero for most characters.
            "grade": [person.i16s(p + 0x1D8 + 22 * g) for g in range(3)],
        }
    job = DataFile(data / "Job.bin")
    for jid, p in job.labels.items():
        if not jid.startswith("JID_"):
            continue
        label = job.string_at(p + 0x20)
        jobs[str(id_hash(jid))] = {
            "id": jid,
            "name": BASE_CLASS_NAMES.get(jid) or names.get(label, jid),
            "tier": job.data[p + 0x31],  # Class rank used by the game's class-change menu.
            # GameHr_6d5d00 adds mount bond growth only for classes with 配備 (+0x60) == 2.
            "mounted": job.data[p + 0x60] == 2,
            # 配備 (+0x60) is 0 only for enemy-only classes (monsters, bosses, mounts).
            "player": job.data[p + 0x60] != 0,
            "base": job.i16s(p + 0x120),
            "bonus": job.i16s(p + 0x136),
            "limit": job.i16s(p + 0x14C),
            "defaultGrowth": job.i16s(p + 0x162),
            "growth": job.i16s(p + 0x178),
            # Class minimum stats (s8 HP..Cha at +0x219, after 系統 at +0x218).
            "floor": list(struct.unpack_from("<9b", job.data, p + 0x219)),
        }
    # Mounts (RID_ rows in Job.bin): kind +0x20 must match the class's default mount
    # kind for the bonus to apply (growth routine 0x6d77c0); per bond level 1..5, 11 s8
    # stat bonuses at +0x90 and growth bonuses at +0xC7 (HP..Cha, sight, move).
    names_ride = messages(root / "romfs/Msg/USen/Ride.msbt.zst")
    mounts = {}
    for rid, p in job.labels.items():
        if not rid.startswith("RID_"):
            continue
        mounts[format(fnv64(rid), "016x")] = {
            "id": rid,
            "name": names_ride.get(job.string_at(p + 0x28) or "") or rid,
            "kind": job.data[p + 0x20],
            "growth": [list(struct.unpack_from("<9b", job.data, p + 0xC7 + 11 * level)) for level in range(5)],
            "bonus": [list(struct.unpack_from("<9b", job.data, p + 0x90 + 11 * level)) for level in range(5)],
        }
    kinds = {m["id"]: m["kind"] for m in mounts.values()}
    for jid, p in job.labels.items():
        if jid.startswith("JID_"):
            default = job.string_at(p + 0x68)
            # Class's default mount (+0x68) gives the mount kind it accepts; +0x78 scales
            # the mount's growth bonus (2 for Charioteer).
            jobs[str(id_hash(jid))]["mountKind"] = kinds.get(default, 0)
            jobs[str(id_hash(jid))]["mountMult"] = job.data[p + 0x78]
    # Bond levels: cumulative experience from Growth.bin EID_乗り物レベル (child rows
    # hold level at +0x20 and the experience to reach it at +0x22).
    growth_rows = struct.unpack_from("<Q", growth.data, growth.labels["EID_乗り物レベル"] + 0x20)[0] + 32
    thresholds, total = [], 0
    for k in range(5):
        total += struct.unpack_from("<H", growth.data, growth_rows + 0x20 + 0x28 * k + 2)[0]
        thresholds.append(total)
    return {"stats": ["hp", "str", "mag", "dex", "spd", "lck", "def", "res", "cha"],
            "persons": persons, "jobs": jobs, "mounts": mounts, "bondThresholds": thresholds}


if __name__ == "__main__":
    root = Path(sys.argv[1])
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).with_name("growth-data.json")
    result = build(root)
    out.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{len(result['persons'])} persons, {len(result['jobs'])} jobs -> {out}")
