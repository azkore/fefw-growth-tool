// Growth tool: reads units from a Fortune's Weave save and uses the game's own
// level-up rules (ported from game_Unit_LevelUp / GameHr_8c5c60 / GameHr_6d5d00
// in fefw-xp-decomp) to forecast a unit's level-ups from its saved seed and to
// show how its current stats compare with all possible outcomes of its path.
'use strict';

const DATA = window.GROWTH_DATA;
// The game's stat order (also the save's and the data's).
const STATS = ['HP', 'Str', 'Mag', 'Dex', 'Spd', 'Lck', 'Def', 'Res', 'Cha'];
// The order players usually read them in.
const SHOW = [0, 1, 2, 4, 3, 6, 7, 5, 8];

// ---------- RNG and level-up (game code) ----------

const mt = (x, add) => (Math.imul(1812433253, (x ^ (x >>> 30)) >>> 0) + add) >>> 0;

function generator(seed) {
  const a = mt(seed >>> 0, 0), b = mt(a, 1), c = mt(b, 2), d = mt(c, 3);
  return [a, b, c, d];
}

function next(state) {
  const [a, b, c, d] = state;
  const t = (a ^ (a << 11)) >>> 0;
  const n = (d ^ (d >>> 19) ^ t ^ (t >>> 8)) >>> 0;
  state[0] = b; state[1] = c; state[2] = d; state[3] = n;
  return n;
}

// The unit's next seed after a level-up or an exam: the first output of a fresh
// generator, whatever the level-up consumed.
const advance = (seed) => next(generator(seed)) & 0x7fffffff;

// One random-growth level-up. Returns the gain per stat (game order), with
// gains.detail[stat] describing how it came about: growth rate, points guaranteed by
// 100%+ growth, the roll of each pass (0-100, rises if below the remaining growth),
// whether a minimum-gain pick raised it, or why it didn't roll (cap, no growth).
function levelUp(seed, rates, minGains, stats, caps, withDetail = false) {
  const state = generator(seed);
  const entries = [];
  const detail = withDetail ? STATS.map((_, i) => ({ rate: rates[i], guaranteed: 0, rolls: [], picked: false, capped: stats[i] >= caps[i] })) : null;
  rates.forEach((rate, i) => { if (rate >= 1 && stats[i] < caps[i]) entries.push({ i, rate, result: 0 }); });
  const wanted = Math.min(minGains, entries.length);
  const needed = Math.max(1, wanted);
  let hits = 0;
  for (let pass = 0; ; pass++) {
    for (const e of entries) {
      let g = e.rate, guaranteed = 0;
      if (g >= 100) {
        const k = Math.floor(((g >= 199 ? g - 199 : 0) + 99) / 100);
        guaranteed = k + 1;
        g -= 100 * k + 100;
      }
      if (detail) { detail[e.i].guaranteed = guaranteed; detail[e.i].chance = g; }
      if (g < 1) { e.result = guaranteed; continue; }
      const roll = (next(state) & 0x7fffffff) % 1000000;
      if (detail) detail[e.i].rolls[pass] = roll / 10000;
      e.result = (g * 10000 > roll ? 1 : 0) + guaranteed;
    }
    hits = entries.filter((e) => e.result).length;
    if (!(needed > hits && pass < 3)) break;
  }
  // Still short of the minimum: pick among the stats that didn't rise, weighted by growth.
  for (let n = 0; n < wanted - hits; n++) {
    const zero = entries.filter((e) => !e.result);
    const total = zero.reduce((s, e) => s + 100 * e.rate, 0);
    if (!zero.length || total <= 0) continue;
    let k = (next(state) & 0x7fffffff) % total;
    for (const e of zero) {
      k -= 100 * e.rate;
      if (k < 0) { e.result = 1; if (detail) detail[e.i].picked = true; break; }
    }
  }
  const gains = STATS.map(() => 0);
  for (const e of entries) {
    for (let n = 0; n < e.result && stats[e.i] + gains[e.i] < caps[e.i]; n++) gains[e.i]++;
  }
  if (detail) gains.detail = detail;
  return gains;
}

// ---------- growth rates and caps (game data) ----------

// Mu's growth skill (SID_[e]成長の兆し) adds 20 to every growth rate; the amount is
// the skill's own data, read by the game's growth callback from skill +0x1da.
const SIGN_OF_GROWTH = 20;
const hasSignOfGrowth = (person) => person.id === 'PID_ムウ';

function rates(person, job, extra) {
  return STATS.map((_, i) => {
    const own = person.growth[i] || job.defaultGrowth[i];
    return Math.max(0, own + job.growth[i] + (hasSignOfGrowth(person) ? SIGN_OF_GROWTH : 0) + (extra?.[i] ?? 0));
  });
}

// Growth rates for a level-up at `level`, including the mount the unit had then.
const ratesAt = (person, job, setup, level) => rates(person, job, setup.mountAt?.(level, job));

const caps = (person, job) => STATS.map((_, i) => Math.min(person.limit[i], job.limit[i]));

// ---------- save reading ----------

const fnv1 = (text) => {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) h = (Math.imul(h, 0x01000193) >>> 0) ^ b;
  return h >>> 0;
};

function decompressSave(bytes) {
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0x28 && bytes[i + 1] === 0xb5 && bytes[i + 2] === 0x2f && bytes[i + 3] === 0xfd) {
      return fzstd.decompress(bytes.subarray(i));
    }
  }
  throw new Error("This doesn't look like a Fortune's Weave save (no compressed data found).");
}

// From the save's uncompressed header after magic DD BC EF CD: mode +0x26, difficulty
// +0x27 (0 Normal, 1 Hard, 2 Lunatic), route +0x28, part +0x29, chapter +0x2a. The
// game's header builder (0x87cc94) copies them from GameModeData +0xc/+0xd/+0xf.
const headerInfo = (bytes) => (bytes[0] === 0xdd && bytes[1] === 0xbc && bytes[2] === 0xef && bytes[3] === 0xcd
  ? { part: bytes[0x29], difficulty: bytes[0x27] } : { part: null, difficulty: null });

// Units of the save's UnitPool section (the army, as fefw-editor also reads it).
function readUnits(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u32 = (at) => view.getUint32(at, true);
  const ptr = (at) => (u32(at) & 0xffffff) - 32;
  const top = u32(0);
  const table = (top & 0xffffff) - 32, count = top >>> 24;
  let pool = -1;
  for (let i = 0; i < count; i++) {
    if (u32(table + 8 * i) === fnv1('UnitPool')) pool = u32(table + 8 * i + 4) - 32;
  }
  if (pool < 0) throw new Error('The save has no unit list.');
  const end = ptr(pool);
  const units = [];
  // Force groups: a 4-byte group header, then unit records chained by an end pointer
  // with 0x24 after it. Battle saves don't always state a group's count, so records
  // are recognised by that shape instead of counted.
  const isRecord = (at) => at + 60 <= end && data[at + 4] === 0x24 && ptr(at) > at && ptr(at) <= end;
  // The first group is the player's army (force 0 in battle saves, 4 elsewhere); later
  // groups are enemies and other sides, whose header bytes aren't reliable in battle saves.
  let at = pool + 4, force = 0, group = -1;
  while (at + 4 <= end) {
    if (!isRecord(at)) {
      if (data[at] === 0xff) break;
      force = data[at + 1];
      group++;
      at += 4;
      continue;
    }
    {
      const next = ptr(at);
      units.push({
        force,
        player: group <= 0,
        person: u32(at + 10) >>> 0,
        job: u32(at + 14) >>> 0,
        seed: u32(at + 18) >>> 0,
        // Points gained from level-ups; the unit's stat is its character base plus these.
        gained: STATS.map((_, i) => view.getInt16(at + 37 + 2 * i, true)),
        level: data[at + 59],
        mount: readMount(data.subarray(at, next)),
      });
      at = next;
    }
  }
  return units;
}

// The unit's mount block (reader 0x93efa0), found by the mount's 64-bit id in the
// unit record: [u8 version][u64 RID id][u8]; version 6+ adds a u32, version 5+ a u32;
// then [u16 length][name], [u8 count] and, from version 4, count x [rider key u8,
// bond u16]. Returns { id, name, bonds: {riderKey: bond} } or null.
const MOUNT_IDS = Object.keys(DATA.mounts ?? {}).map((hex) => [hex, Uint8Array.from(hex.match(/../g).reverse(), (b) => parseInt(b, 16))]);
function readMount(rec) {
  for (const [hex, id] of MOUNT_IDS) {
    for (let i = 1; i + 8 <= rec.length; i++) {
      if (rec[i] !== id[0] || !id.every((b, k) => rec[i + k] === b)) continue;
      const version = rec[i - 1];
      if (version < 4 || version > 16) continue;
      let at = i + 8 + 1 + (version >= 6 ? 4 : 0) + (version >= 5 ? 4 : 0);
      const len = rec[at] | (rec[at + 1] << 8);
      const name = new TextDecoder().decode(rec.subarray(at + 2, at + 2 + len)).replace(/[\x00-\x1f]/g, '');
      at += 2 + len;
      const count = rec[at++], bonds = {};
      for (let k = 0; k < count && at + 3 <= rec.length; k++, at += 3) bonds[rec[at]] = (rec[at + 1] | (rec[at + 2] << 8)) & 0xfff;
      return { id: hex, name, bonds };
    }
  }
  return null;
}

// Mount growth for a level-up (growth routine 0x6d77c0): only for a mounted class whose
// default mount kind matches the mount's; the bonus at the rider's bond level, scaled
// by the class's multiplier. Bond level = number of thresholds reached (1..5).
function mountGrowth(person, job, mount) {
  const m = mount && DATA.mounts?.[mount.id];
  if (!m || !job?.mounted || !job.mountKind || m.kind !== job.mountKind) return null;
  const bond = mount.bonds[person.index] ?? 0;
  const level = Math.max(1, DATA.bondThresholds.filter((t) => t <= bond).length);
  return m.growth[level - 1].map((g) => g * (job.mountMult || 1));
}

// ---------- class path ----------

// path: [{level, job, exam}] sorted by level. The class of entry L applies from the
// level-up at L on; an exam at L is taken at level L, before that level-up.
const jobAt = (path, level) => path.filter((p) => p.level <= level).pop() ?? path[0];

// Seed steps (level-ups plus exams) from one snapshot's seed to another's, or -1.
function seedSteps(from, to, max) {
  let seed = from.seed;
  for (let n = 0; n <= max; n++) {
    if (seed === to.seed) return n;
    seed = advance(seed);
  }
  return -1;
}

// Replays a unit from snapshot a to snapshot b with its class changing to b's at
// level `change` and `exams` exams taken there; true if it reproduces b exactly.
function replays(person, a, b, change, exams, setup) {
  let seed = a.seed;
  const gained = [...a.gained];
  // A passed exam uses one seed step and raises stats to the new class's minimums.
  const examsAt = (level) => {
    if (level !== change) return;
    for (let n = 0; n < exams; n++) seed = advance(seed);
    if (exams > 0 && DATA.jobs[b.job]) {
      const stats = gained.map((g, i) => person.base[i] + g);
      applyFloors(stats, DATA.jobs[b.job], setup.gradeBonus).forEach((r, i) => { gained[i] += r; });
    }
  };
  for (let level = a.level; level < b.level; level++) {
    examsAt(level);
    const job = DATA.jobs[level < change ? a.job : b.job];
    if (!job) return false;
    const stats = gained.map((g, i) => person.base[i] + g);
    const gains = levelUp(seed, ratesAt(person, job, setup, level), minGains(person, setup, level), stats, caps(person, job));
    gains.forEach((g, i) => { gained[i] += g; });
    seed = advance(seed);
  }
  examsAt(b.level);
  return seed === b.seed && gained.every((g, i) => g === b.gained[i]);
}

// The class path the saves support, as rows marked seen, inferred, ambiguous or
// assumed. snapshots: the person's unit in every loaded file ({file, level, job, seed, gained}).
// Snapshots on the current save's timeline (their seed leads to the current one),
// earliest first, each with its seed-step distance to the current save.
function timelineOf(snapshots, current) {
  const chain = [];
  const isCurrent = (s) => s.seed === current.seed && String(s.job) === String(current.job) && s.level === current.level;
  for (const s of snapshots) {
    // Same seed in another class is a separate state: changing to an already
    // certified class uses no seed step.
    if (s.level > current.level || chain.some((c) => c.seed === s.seed && String(c.job) === String(s.job))) continue;
    const steps = seedSteps(s, current, current.level - s.level + 30);
    if (steps >= 0) chain.push({ ...s, steps });
  }
  return chain.sort((a, b) => a.level - b.level || b.steps - a.steps || isCurrent(a) - isCurrent(b));
}

function inferPath(person, snapshots, current, setup, join) {
  const chain = timelineOf(snapshots, current);
  const rows = [];
  const first = chain[0];
  // The unit's own history starts at its join level, in the class its join levelling
  // ended in.
  if (first.level === join.level) {
    rows.push({ level: join.level, job: String(first.job), source: 'seen', note: `Lv ${join.level} in ${first.file}` });
  } else {
    const start = planJob(person, join.level);
    rows.push({ level: join.level, job: DATA.jobs[start] ? start : String(first.job), source: 'data', note: 'class the game gives the unit when it joins' });
    if (String(first.job) !== rows[0].job) {
      rows.push({ level: first.level, job: String(first.job), source: 'assumed', note: `in this class at Lv ${first.level} in ${first.file}; the change may have been earlier` });
    }
  }
  for (let k = 0; k + 1 < chain.length; k++) {
    const a = chain[k], b = chain[k + 1];
    if (String(a.job) === String(b.job)) continue;
    const exams = a.steps - b.steps - (b.level - a.level);
    const fits = [];
    for (let level = a.level; level <= b.level; level++) {
      if (exams >= 0 && replays(person, a, b, level, exams, setup)) fits.push(level);
    }
    const between = `between ${a.file} (Lv ${a.level}) and ${b.file} (Lv ${b.level})`;
    if (fits.length === 1) {
      rows.push({ level: fits[0], job: String(b.job), exam: exams > 0, source: 'inferred', note: `the only level that reproduces the seeds and stats ${between}` });
    } else if (fits.length) {
      rows.push({ level: fits[0], job: String(b.job), exam: exams > 0, source: 'ambiguous', note: `could be Lv ${fits.join(', ')} (${between})` });
    } else {
      rows.push({ level: b.level, job: String(b.job), exam: exams > 0, source: 'assumed', note: `no level reproduces the saves ${between}` });
    }
  }
  return rows;
}

// Past level-ups replayed from the earliest save on the current timeline up to the
// current level, plus whether that replay reproduces the current save exactly (if
// it doesn't, the class path or exams between those saves are wrong). Levels before
// that earliest save can't be replayed: their seeds aren't in any loaded file.
function pastLevelUps(unit, setup, path, snapshots) {
  const first = timelineOf(snapshots, unit)[0];
  if (!first || first.level >= unit.level) return { rows: [], from: first?.level ?? unit.level, file: first?.file, matches: true };
  const rows = forecast(first, setup, path, unit.level);
  const last = rows.filter((r) => !r.exam).at(-1);
  // Exams taken at the current level, after its last level-up, advance the seed too
  // without changing stats, so a few extra seed steps still count as a match.
  const examsSince = seedSteps({ seed: advance(rows.at(-1).seed) }, unit, 3);
  const matches = examsSince >= 0 && last.stats.every((v, i) => v === statsOf(unit)[i]);
  return { rows, from: first.level, file: first.file, stats: statsOf(first), matches, examsSince };
}

// Inferred rows overridden by the user's own rows at the same level.
function pathFor(person, snapshots, current, setup, join) {
  const own = setup.user.map((r) => ({ ...r, source: 'user' }));
  const levels = new Set(own.map((r) => r.level));
  return [...inferPath(person, snapshots, current, setup, join).filter((r) => !levels.has(r.level)), ...own]
    .sort((a, b) => a.level - b.level);
}

function examDefault(job, level, unit, timeline, path) {
  // The shared base class needs no exam. An earlier path entry also establishes
  // access, whether the unit joined in that class or learned it along the way.
  if (DATA.jobs[job]?.id === 'JID_無職' || path.some((row) => row.level < level && String(row.job) === job)) return false;
  // At the saved level or later, include the live save's class and all earlier
  // snapshots on its timeline. For a historical edit, a save at the same level
  // may already include the exam being reconstructed, so use lower levels only.
  if (level >= unit.level && String(unit.job) === job) return false;
  return !timeline.some((save) => String(save.job) === job && (level >= unit.level || save.level < level));
}

// ---------- joining ----------

// How a unit is levelled to its join level. Multipliers are the game's own:
// story creation 1.0, scouting and the shared create-if-missing helper 0.8
// (自成_スカウト_成長率倍率), Part 3 joins 0.8, the protagonist merge 0.7.
const JOIN_KINDS = {
  story: { mult: 1, label: 'story join (100% growth)' },
  scout: { mult: 0.8, label: 'scouted or created early (80% growth)' },
  merge: { mult: 0.7, label: 'protagonist merge (70% growth)' },
};

// The class the join levelling uses at a level: the character's personal plan
// (Growth.bin GLID_), else its default class throughout.
function planJob(person, level) {
  const plan = person.plan ?? [[1, String(jobHashOf(person.job))]];
  return (plan.filter(([l]) => l <= level).pop() ?? plan[0])[1];
}

// Stats gained on the way to the join level (GameHr_6d5120): no dice. Each level adds
// trunc(multiplier x growth) to a per-stat accumulator; 100 gives a point. If a level
// gives fewer points than the minimum, the stats that gained nothing get one each in
// order of largest accumulator (ties: earlier stat first), and those accumulators reset.
// Leftovers are dropped. Checked against saved units of story, scouted and prologue
// characters (Lilian, Lysander, Guzran, Yang Jie, Eshmel, Hong Hua, Troy).
function autoGrow(person, joinLevel, kind, part3) {
  const mult = Math.fround(JOIN_KINDS[kind].mult);
  const acc = STATS.map(() => 0), gained = STATS.map(() => 0);
  const min = person.minGains[part3 ? 1 : 0];
  for (let level = 1; level < joinLevel; level++) {
    const job = DATA.jobs[planJob(person, level)];
    const r = rates(person, job);
    let got = 0;
    const none = [];
    for (let i = 0; i < STATS.length; i++) {
      acc[i] += Math.max(0, Math.trunc(Math.fround(mult * Math.max(0, r[i]))));
      if (acc[i] >= 100) {
        gained[i] += Math.floor(acc[i] / 100);
        got += Math.floor(acc[i] / 100);
        acc[i] %= 100;
      } else {
        none.push(i);
      }
    }
    if (min > got) {
      for (const i of none.sort((a, b) => acc[b] - acc[a] || a - b).slice(0, min - got)) {
        gained[i] += 1;
        acc[i] = 0;
      }
    }
  }
  return gained;
}

const mountedBeforeJoin = (person, joinLevel) =>
  Array.from({ length: joinLevel - 1 }, (_, k) => DATA.jobs[planJob(person, k + 1)]?.mounted).some(Boolean);

// Where the unit's own random level-ups start. A save that still holds the unit's
// exact join stats confirms it; otherwise the character data gives the level of
// story joins, and the earliest save is the latest possible level for the rest.
function findJoin(person, snapshots) {
  const sorted = [...snapshots].sort((a, b) => a.level - b.level);
  for (const s of sorted) {
    for (const kind of Object.keys(JOIN_KINDS)) {
      // The save's own story part was the part when it joined, if it still holds the join stats.
      if (autoGrow(person, s.level, kind, (s.part ?? 0) >= 3).every((g, i) => g === s.gained[i])) {
        return { level: s.level, kind, source: 'seen', note: `${s.file} holds exactly the stats of a ${JOIN_KINDS[kind].label} at Lv ${s.level}` };
      }
    }
  }
  if (person.join.fixed) {
    return { level: person.join.fixed, kind: 'story', source: 'data', note: `the game's character data sets this join at Lv ${person.join.fixed}` };
  }
  const first = sorted[0];
  return { level: first?.level ?? 1, kind: 'scout', source: 'assumed', note: first ? `no save shows the join stats; ${first.file} has the unit at Lv ${first.level}, so it joined at that level or earlier` : '' };
}

function joinFor(person, snapshots, setup) {
  const found = findJoin(person, snapshots);
  // Join not in the loaded saves and no fixed join level: the unit may already have
  // rolled level-ups by its earliest save, so luck starts from that save's real stats
  // rather than from computed join stats.
  if (!setup.join && found.source === 'assumed' && snapshots.length) {
    const first = [...snapshots].sort((a, b) => a.level - b.level)[0];
    return {
      ...found, level: first.level, source: 'earliest', found, stats: statsOf(first),
      note: `the join isn't in the loaded saves, so luck starts from ${first.file} (Lv ${first.level}) with its real stats; load a save from when the unit joined to include the earlier levels`,
    };
  }
  const join = setup.join ? { ...setup.join, source: 'user', note: '' } : found;
  const gained = autoGrow(person, join.level, join.kind, !!setup.part3At?.(join.level));
  return { ...join, found, stats: gained.map((g, i) => person.base[i] + g) };
}

function jobHashOf(jid) {
  // The save's 32-bit id: low half of 64-bit FNV-1 of the id string.
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(jid ?? '')) h = ((h * 0x100000001b3n) & 0xffffffffffffffffn) ^ BigInt(b);
  return Number(h & 0xffffffffn);
}

// ---------- forecast and distribution ----------

function forecast(unit, setup, path, toLevel) {
  const person = DATA.persons[unit.person];
  let seed = unit.seed;
  const stats = STATS.map((_, i) => person.base[i] + unit.gained[i]);
  const rows = [];
  for (let level = unit.level; level < toLevel && level < 99; level++) {
    const entry = jobAt(path, level);
    // An exam planned at the unit's current level that already shows in its class
    // was taken before the save.
    const taken = level === unit.level && String(unit.job) === String(entry.job);
    if (entry.level === level && entry.exam && !taken) {
      const raised = applyFloors(stats, DATA.jobs[entry.job], setup.gradeBonus);
      rows.push({ exam: true, level, job: entry.job, seed, gains: raised, stats: [...stats] });
      seed = advance(seed);
    }
    const job = DATA.jobs[entry.job];
    const min = minGains(person, setup, level);
    const gains = levelUp(seed, ratesAt(person, job, setup, level), min, stats, caps(person, job), true);
    gains.forEach((g, i) => { stats[i] += g; });
    rows.push({ level, job: entry.job, gains, detail: gains.detail, min, stats: [...stats], seed });
    seed = advance(seed);
  }
  return rows;
}

// The unit's real stats at a level, and where they come from, or null if unknown.
// Current level: the save. Future: computed from the saved seed and the plan.
// Past: only from a checkpoint at exactly that level, since past stats aren't stored
// in the current save and the seed can't be run backward.
function statsAtLevel(unit, setup, path, snapshots, level) {
  if (level === unit.level) return { stats: statsOf(unit), source: 'current', note: 'your current save' };
  if (level > unit.level) {
    const rows = forecast(unit, setup, path, level).filter((r) => !r.exam);
    const row = rows.at(-1);
    if (!row || row.level !== level - 1) return null;
    return { stats: row.stats, source: 'forecast', note: 'computed from the saved seed and the plan' };
  }
  const snap = timelineOf(snapshots, unit).find((s) => s.level === level);
  if (snap) return { stats: statsOf(snap), source: 'snapshot', note: `from ${snap.file}` };
  // Between the earliest loaded save and now, the replay knows every level exactly,
  // provided it reproduces the current save.
  const past = pastLevelUps(unit, setup, path, snapshots);
  const row = past.matches && past.rows.find((r) => !r.exam && r.level === level - 1);
  return row ? { stats: row.stats, source: 'replay', note: `replayed from ${past.file}` } : null;
}

// Minimum gains for the level-up at `level`: the game picks it from the story part it
// is in at that moment (Part 3 uses the second value). setup.part3At answers that.
const minGains = (person, setup, level) => person.minGains[setup.part3At?.(level) ? 1 : 0];

// Passing an exam raises each stat below the exam class's minimum (Job +0x219) up to
// it: installed routine 0x96c1d0, run by the exam step 0x8bff00 through 0x96be30 mode 0.
// Plain class changes (mode 1) don't. The game compares the stat including the
// character's difficulty adjustment (`bonus`). Changes `stats`, returns the raises.
function applyFloors(stats, job, bonus) {
  return STATS.map((_, i) => {
    const raise = Math.max(0, (job?.floor?.[i] ?? 0) - stats[i] - (bonus?.[i] ?? 0));
    stats[i] += raise;
    return raise;
  });
}

// Exams the luck view's range passes through: before the level-up at their level, plus
// one at the end level if the save already shows its class (taken before the save).
function examsIn(unit, path, from, to) {
  return path.filter((p) => p.exam && p.level >= from && (p.level < to
    || (p.level === to && to === unit.level && String(unit.job) === String(p.job))));
}

// Distribution of stats at `toLevel` over many random seeds, following the same
// path from the join level and stats.
function distribution(unit, setup, path, join, toLevel, runs = RUNS) {
  const person = DATA.persons[unit.person];
  const counts = STATS.map(() => new Map()), totals = new Map();
  const joinTotal = join.stats.reduce((s, v) => s + v, 0);
  const exams = examsIn(unit, path, join.level, toLevel);
  for (let r = 0; r < runs; r++) {
    let seed = (Math.random() * 0x80000000) >>> 0;
    const stats = [...join.stats];
    for (let level = join.level; level < toLevel; level++) {
      for (const exam of exams) if (exam.level === level) applyFloors(stats, DATA.jobs[exam.job], setup.gradeBonus);
      const job = DATA.jobs[jobAt(path, level).job];
      const gains = levelUp(seed, ratesAt(person, job, setup, level), minGains(person, setup, level), stats, caps(person, job));
      gains.forEach((g, i) => { stats[i] += g; });
      seed = advance(seed);
    }
    for (const exam of exams) if (exam.level === toLevel) applyFloors(stats, DATA.jobs[exam.job], setup.gradeBonus);
    stats.forEach((v, i) => counts[i].set(v, (counts[i].get(v) ?? 0) + 1));
    const gained = stats.reduce((s, v) => s + v, 0) - joinTotal;
    totals.set(gained, (totals.get(gained) ?? 0) + 1);
  }
  const summary = (map) => {
    const values = [...map.entries()].sort((a, b) => a[0] - b[0]);
    const mean = values.reduce((s, [v, c]) => s + v * c, 0) / runs;
    const quantile = (q) => { let acc = 0; for (const [v, c] of values) { acc += c; if (acc >= q * runs) return v; } return values.at(-1)[0]; };
    return { values, mean, low: quantile(0.25), high: quantile(0.75), runs };
  };
  return { stats: counts.map(summary), total: summary(totals) };
}

const RUNS = 20000;

// The same distributions calculated exactly instead of simulated. One level-up is
// worked out over every combination of rolled stats, following levelUp: a pass with
// too few stats risen is rerolled up to three times, then the shortfall is filled by
// growth-weighted picks among the stats that didn't rise. Levels are then combined
// as independent, as if each seed were a fresh random number. Caps are applied to
// each stat's end value; the rare effect of a capped stat leaving the rolls (which
// changes rerolls and picks for the others) is not modelled.
function levelOutcomes(rates, minGains) {
  const entries = [];
  rates.forEach((rate, i) => { if (rate >= 1) entries.push({ i, rate }); });
  const wanted = Math.min(minGains, entries.length), needed = Math.max(1, wanted);
  for (const e of entries) {
    let g = e.rate;
    e.guaranteed = 0;
    if (g >= 100) {
      const k = Math.floor(((g >= 199 ? g - 199 : 0) + 99) / 100);
      e.guaranteed = k + 1;
      g -= 100 * k + 100;
    }
    e.p = g >= 1 ? Math.min(1, g / 100) : 0;
  }
  const rolled = entries.filter((e) => e.p > 0);
  const passes = [];
  let short = 0;
  for (let mask = 0; mask < 1 << rolled.length; mask++) {
    let p = 1;
    const bits = new Map();
    rolled.forEach((e, k) => { const on = (mask >> k) & 1; p *= on ? e.p : 1 - e.p; bits.set(e, on); });
    if (p === 0) continue;
    const result = entries.map((e) => e.guaranteed + (bits.get(e) ?? 0));
    const hits = result.filter(Boolean).length;
    if (hits < needed) short += p;
    passes.push({ p, result, hits });
  }
  const out = [];
  // Sequential weighted picks without replacement among stats still at zero.
  const fill = (result, left, p) => {
    const zero = entries.map((e, k) => k).filter((k) => !result[k]);
    const total = zero.reduce((s, k) => s + entries[k].rate, 0);
    if (left <= 0 || !zero.length || total <= 0) { out.push({ p, result }); return; }
    for (const k of zero) {
      const next = [...result];
      next[k] = 1;
      fill(next, left - 1, p * entries[k].rate / total);
    }
  };
  for (const { p, result, hits } of passes) {
    if (hits >= needed) out.push({ p: p * (1 + short + short ** 2 + short ** 3), result });
    else fill(result, wanted - hits, p * short ** 3);
  }
  return out.map(({ p, result }) => {
    const gains = STATS.map(() => 0);
    entries.forEach((e, k) => { gains[e.i] = result[k]; });
    return { p, gains };
  });
}

const addDist = (a, b) => {
  const out = new Map();
  for (const [x, p] of a) for (const [y, q] of b) out.set(x + y, (out.get(x + y) ?? 0) + p * q);
  return out;
};

function exactDistribution(unit, setup, path, join, toLevel) {
  const person = DATA.persons[unit.person];
  // Per stat: distribution of its value; overall: distribution of total gains.
  let stats = STATS.map((_, i) => new Map([[join.stats[i], 1]])), total = new Map([[0, 1]]);
  const cache = new Map(), exams = examsIn(unit, path, join.level, toLevel), floored = new Set();
  // Exam minimums act on a stat's value; the overall total can't follow that exactly,
  // so it's flagged when a minimum can actually raise a stat.
  const floor = (job) => {
    stats = stats.map((d, i) => {
      const f = (job?.floor?.[i] ?? 0) - (setup.gradeBonus?.[i] ?? 0), m = new Map();
      for (const [v, p] of d) { if (v < f) floored.add(i); m.set(Math.max(v, f), (m.get(Math.max(v, f)) ?? 0) + p); }
      return m;
    });
  };
  for (let level = join.level; level < toLevel; level++) {
    for (const exam of exams) if (exam.level === level) floor(DATA.jobs[exam.job]);
    const job = DATA.jobs[jobAt(path, level).job];
    const min = minGains(person, setup, level);
    const r = ratesAt(person, job, setup, level), key = `${r}|${min}`;
    if (!cache.has(key)) {
      const outcomes = levelOutcomes(r, min);
      const per = STATS.map((_, i) => { const m = new Map(); for (const o of outcomes) m.set(o.gains[i], (m.get(o.gains[i]) ?? 0) + o.p); return m; });
      const sum = new Map();
      for (const o of outcomes) { const s = o.gains.reduce((a, b) => a + b, 0); sum.set(s, (sum.get(s) ?? 0) + o.p); }
      cache.set(key, { per, sum });
    }
    const { per, sum } = cache.get(key);
    stats = stats.map((d, i) => addDist(d, per[i]));
    total = addDist(total, sum);
  }
  for (const exam of exams) if (exam.level === toLevel) floor(DATA.jobs[exam.job]);
  const cap = caps(person, DATA.jobs[jobAt(path, toLevel - 1).job]);
  const summary = (map) => {
    const values = [...map.entries()].filter(([, p]) => p > 0).sort((a, b) => a[0] - b[0]);
    const mean = values.reduce((s, [v, p]) => s + v * p, 0);
    const quantile = (q) => { let acc = 0; for (const [v, p] of values) { acc += p; if (acc >= q - 1e-12) return v; } return values.at(-1)[0]; };
    return { values, mean, low: quantile(0.25), high: quantile(0.75), runs: 1 };
  };
  const capped = [];
  const finals = stats.map((d, i) => {
    const m = new Map();
    for (const [value, p] of d) {
      const v = Math.min(value, cap[i]);
      if (value > cap[i]) capped.push(i);
      m.set(v, (m.get(v) ?? 0) + p);
    }
    return summary(m);
  });
  return { stats: finals, total: summary(total), capReachable: [...new Set(capped)], floorReachable: [...floored] };
}

// Share of runs below a value, counting ties as half: the percentile Turam and FE Forge show.
function percentile(summary, value) {
  let below = 0, same = 0, above = 0;
  for (const [v, c] of summary.values) { if (v < value) below += c; else if (v === value) same += c; else above += c; }
  const { runs } = summary;
  return { below: below / runs, same: same / runs, above: above / runs, runs, mid: 100 * (below + same / 2) / runs };
}

// A share as a percentage, more precise the closer it is to 0% or 100%: 27%, 1.3%,
// 0.8%, 0.0003%, 99.2%. `rest` is the remaining share, summed separately because
// 1 - share would lose a tiny remainder. A simulation can't tell less than one run in
// `runs` from never, so it doesn't claim 0% or 100%.
function shareText(share, rest, runs = 1) {
  const tail = 100 * Math.min(share, rest), low = share <= rest;
  const smallest = runs > 1 ? 100 / runs : 1e-6;
  if (tail === 0 && runs === 1) return low ? '0%' : '100%';
  if (tail < smallest * (1 - 1e-9)) {
    const digits = Math.max(0, Math.ceil(-Math.log10(smallest) - 1e-9));
    return low ? `<${smallest.toFixed(digits)}%` : `>${(100 - smallest).toFixed(digits)}%`;
  }
  // One decimal from 1% to 10%, one significant digit below that.
  const digits = tail >= 9.95 ? 0 : Math.max(1, -Math.floor(Math.log10(Number(tail.toPrecision(1))) + 1e-9));
  return `${(low ? tail : 100 - tail).toFixed(digits)}%`;
}

const rankText = ({ below, same, above, runs }) => {
  const worse = below + same / 2, better = above + same / 2;
  return worse >= better ? `Top ${shareText(better, worse, runs)}` : `Bottom ${shareText(worse, better, runs)}`;
};

// Percentile shading: green above the middle, red below, stronger further out; plain
// within a few points of 50%.
function pctStyle(mid) {
  const d = (mid - 50) / 50;
  if (Math.abs(d) < 0.1) return '';
  const a = (0.12 + 0.5 * Math.min(1, (Math.abs(d) - 0.1) / 0.9)).toFixed(2);
  return d > 0 ? `background: rgba(40, 160, 70, ${a})` : `background: rgba(210, 50, 50, ${a})`;
}

const GAINS_KEY = 'fefw-growth-tool:show-gains';
const CELL_KEY = 'fefw-growth-tool:cell';
const COLOUR_KEY = 'fefw-growth-tool:colour-percentiles';


// ---------- exports: FE Forge growth map, Turam link ----------

// FE Forge and Turam use this stat order.
const SITE_ORDER = [0, 1, 2, 4, 3, 6, 7, 5, 8]; // HP Str Mag Spd Dex Def Res Lck Cha
const SITE_KEYS = ['hp', 'str', 'mag', 'spd', 'dex', 'def', 'res', 'lck', 'cha'];
const toSite = (stats) => Object.fromEntries(SITE_KEYS.map((k, n) => [k, stats[SITE_ORDER[n]]]));
// Our English class names where FE Forge's differ.
const FEFORGE_CLASSES = { 'Commoner / Noble': 'Noble/Commoner', 'Wing Soldier': 'Winged Soldier' };
const feforgeClass = (id) => FEFORGE_CLASSES[jobName(id)] ?? jobName(id);

// FE Forge Growth Mapper save: start stats at the earliest level whose stats are
// known, then every level-up after it, past and forecast, with class changes and
// exams. Same layout as growth-seed-to-feforge.user.js, which FE Forge imported.
function buildGrowthMap(unit, start, rows, mountOf = () => null) {
  const level = rows.filter((r) => !r.exam);
  if (!level.length) throw new Error('No level-ups to export: raise "to Lv".');
  const out = [], reclasses = [], exams = [], mountChanges = [];
  let pending = null, currentClass = feforgeClass(level[0].job);
  // FE Forge names mounts as the game does (Wild Ornius, ...); bond level 1..5.
  const mountAt = (r) => mountOf(r.level, r.job) ?? { name: 'No mount', level: 1 };
  const firstMount = mountAt(level[0]);
  let currentMount = firstMount;
  for (const r of rows) {
    if (r.exam) { pending = r; continue; }
    const row = out.length, cls = feforgeClass(r.job), changed = row > 0 && cls !== currentClass;
    // The exports don't record pass chances; 100% adds no constraint to FE Forge's roll ranges.
    if (pending) exams.push({ row, unitClass: cls, chance: 100, passed: true, ...(changed ? {} : { keepClass: true }) });
    else if (changed) reclasses.push({ row, unitClass: cls });
    pending = null;
    currentClass = cls;
    const m = mountAt(r);
    if (row > 0 && (m.name !== currentMount.name || m.level !== currentMount.level)) mountChanges.push({ row, mount: m.name, mountLevel: m.level });
    currentMount = m;
    out.push(toSite(r.gains));
  }
  const stamp = new Date().toISOString(), name = unitName(unit);
  return {
    version: 2,
    id: crypto.randomUUID(),
    name: `${name} seed map \u2014 growth tool ${stamp.slice(0, 16).replace('T', ' ')}`,
    savedAt: stamp,
    seed: {
      unit: name,
      statsLevel: start.level,
      startStats: toSite(start.stats),
      availableClasses: [],
      sections: [{
        exam: null, unitClass: feforgeClass(level[0].job), mount: firstMount.name, mountLevel: firstMount.level,
        abilities: [], equipment: [], weapon: null, rows: out, reclasses, exams, comparators: [],
        ...(mountChanges.length ? { mountChanges } : {}),
      }],
    },
  };
}

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// Route of a save from its folder name (named-save-copies style), for Turam's presets.
const routeOf = (file) => ({ Kai: 'cai', Seo: 'theodora', Dit: 'dietrich', Led: 'leda' })[(file.match(/_(Kai|Seo|Dit|Led)-/) ?? [])[1]] ?? '';

// Turam growth-calculator link: our join point as its starting build, the class path
// up to `level`, and the stats at `level` to assess.
function buildTuramLink(unit, join, path, level, stats, file, mountOf = () => null) {
  const character = slug(unitName(unit));
  const presets = TURAM_PRESETS.filter(([id]) => id.startsWith(`${character}:`));
  if (!presets.length) throw new Error(`Turam has no recruitment data for ${unitName(unit)}.`);
  const classId = (id) => (DATA.jobs[id]?.id === 'JID_\u7121\u8077'
    ? (TURAM_NOBLES.includes(character) ? 'noble' : 'commoner')
    : TURAM_CLASS_ALIASES[jobName(id).toLowerCase()] ?? slug(jobName(id)));
  const atLevel = jobAt(path, level).job;
  // Turam stages are [from level, class, mount, bond, Signs of Growth]. Turam always
  // uses bond 5 for a mount, whatever the link says (checked: bond 1 and 5 give the
  // same result), so the bond passed is 5.
  const turamMount = (m) => (m ? TURAM_MOUNTS[m.name.toLowerCase()] ?? slug(m.name) : '');
  const stages = [];
  const lowBond = new Set();
  for (let l = join.level; l < Math.max(level, join.level + 1); l++) {
    const job = jobAt(path, l).job, m = mountOf(l, job);
    if (m && m.level < 5) lowBond.add(`${m.name} (bond level ${m.level})`);
    const id = classId(job), mid = turamMount(m);
    if (!stages.length || stages.at(-1)[1] !== id || stages.at(-1)[2] !== mid) stages.push([l, id, mid, 5, 0]);
  }
  if (stages.length > 12) throw new Error(`Turam allows 12 class stages; this path has ${stages.length}.`);
  const list = (s) => SITE_ORDER.map((i) => s[i]);
  const route = routeOf(file);
  const score = ([id, l, s]) => (id.split(':')[1] === route ? 0 : 1000) + Math.abs(l - join.level) * 100
    + s.reduce((sum, v, i) => sum + Math.abs(v - list(join.stats)[i]), 0);
  const preset = presets.reduce((a, b) => (score(b) < score(a) ? b : a));
  const zeros = SITE_KEYS.map(() => 0);
  const build = [preset[0], route, join.level, stages[0][1], list(join.stats), stages, zeros, zeros, 0];
  // Turam takes stats as shown in game and subtracts the class's and the character's
  // fixed modifiers; our stats exclude both, so they're added here.
  // It also subtracts the mount's fixed stat bonus at bond 5 from the assessed stats
  // (checked: with Wild Ornius set, Spd and Dex come out 2 and 3 lower), so that's added.
  const current = classId(atLevel), mountNow = mountOf(level, atLevel);
  const mountBonus = mountNow ? DATA.mounts[mountNow.id].bonus[4] : null;
  const shown = SITE_KEYS.map((k, n) => list(stats)[n] + (TURAM_CLASS_MODIFIERS[current]?.[k] ?? 0) + (TURAM_CHARACTER_MODIFIERS[character]?.[k] ?? 0)
    + (mountBonus?.[SITE_ORDER[n]] ?? 0));
  const comparison = [0, '', 0, '', character, level, '', shown, 0, [current, turamMount(mountNow), 'none', ''], 1, null, 0, null, null, null];
  const payload = [2, character, level, route, 0, [build], comparison, 'none', '', 0];
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(payload)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  const exact = preset[1] === join.level && preset[2].every((v, i) => v === list(join.stats)[i]);
  return { url: `https://fire-emblem-fortunes-weave.turam.dev/en/tools/growth-calculator/?b=${encoded}`, exact, preset: preset[0], lowBond: [...lowBond] };
}

const download = (name, data) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// Shown on the export buttons: why the sites' percentages differ from this tool's.
const WHY_TURAM = "Turam rates each stat as independent rolls at its growth rate and leaves out the minimum gains per level (the game rerolls a level with too few gains, then tops it up). It expects fewer gains than the game does, so units look luckier there than here. It starts from its own recruitment preset for the character, which can differ from the join stats used here, and assumes mount bond 5.";
const WHY_FEFORGE = "The file has every level-up from the earliest known level, plus the future ones when shown, for FE Forge's Growth Mapper. FE Forge's own percentages model minimum gains only approximately (an even top-up, no rerolls), so they expect slightly fewer gains than the game and rate units somewhat luckier than this tool. The mount and its bond level are included where they give a bonus.";

// ---------- page ----------

const $ = (s) => document.querySelector(s);
// files: [{name, units}]; the current file is the one being analysed, the rest add history.
let files = [], currentFile = null, current = null, shownUnits = [];

const unitName = (u) => DATA.persons[u.person]?.name ?? `unknown 0x${u.person.toString(16)}`;
const jobName = (id) => DATA.jobs[id]?.name ?? 'unknown class';
// Commoner and Noble use one job ID; the character supplies the display name.
const displayJobName = (id, person) => DATA.jobs[id]?.id === 'JID_無職' ? person?.baseClassName ?? 'Base class' : jobName(id);
const statsOf = (u) => STATS.map((_, i) => DATA.persons[u.person].base[i] + u.gained[i]);
const escape = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const JOB_TIERS = ['Base', 'Beginner', 'Specialty', 'Advanced', 'Master', 'Divine', 'Other'];
// Planning cutoffs are not exam requirements. Group Divine with Master at Lv 40
// so low-level plans don't show late-game classes unless the user asks for them.
const JOB_PLANNING_LEVELS = [1, 1, 15, 30, 40, 40, 1];
const lateJobTier = (rank) => rank === 4 || rank === 5;

function jobGroups(person, selected, level, includeAll, tier, query) {
  const seen = new Set(), groups = JOB_TIERS.map(() => []);
  const labelFor = (id, job) => job.id.endsWith('下馬') ? `${job.name} (dismounted)` : displayJobName(id, person);
  const jobs = Object.entries(DATA.jobs)
    // Dismounted variants are left out: a level-up always uses the unit's own (mounted)
    // class, kept at unit+0x190 even while dismounted (GameHr_8c5c60 reads it directly).
    .filter(([id, j]) => (j.player && !j.name.startsWith('JID_') && !j.id.endsWith('下馬')) || id === selected)
    .sort((a, b) => a[1].name.localeCompare(b[1].name) || a[1].id.length - b[1].id.length);
  const selectedLabel = DATA.jobs[selected] ? labelFor(selected, DATA.jobs[selected]) : null;
  for (const [id, job] of jobs) {
    const rank = JOB_TIERS[job.tier] ? job.tier : JOB_TIERS.length - 1;
    // Dancer can be considered early; always keep the saved/planned class visible
    // even if its tier is normally offered later.
    const minLevel = job.id === 'JID_踊り子' ? 1 : JOB_PLANNING_LEVELS[rank];
    if (!includeAll && id !== selected && level < minLevel) continue;
    if (tier !== null && rank !== tier) continue;
    const label = labelFor(id, job);
    const name = label.toLowerCase();
    if (!query.every((word) => name.includes(word))) continue;
    if (seen.has(label) || (id !== selected && label === selectedLabel)) continue;
    seen.add(label);
    groups[rank].push({ id, label, later: level < minLevel });
  }
  return groups;
}

function bindJobPicker(person, path, edit) {
  const picker = $('#job-picker'), search = $('#job-search'), results = $('#job-results');
  const allLevels = $('#job-all-levels'), tiers = [...picker.querySelectorAll('[data-tier]')];
  let trigger, row, tier;

  function showResults() {
    // Search locally: browsing the choices does not rerun forecasts or save a row.
    const words = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const groups = jobGroups(person, String(row.job), row.level, allLevels.checked, tier, words);
    results.innerHTML = groups.map((group, rank) => !group.length ? '' : `
      <div class="job-group"><h4>${JOB_TIERS[rank]}</h4>${group.map(({ id, label, later }) => `
        <button type="button" data-job="${escape(id)}"${id === String(row.job) ? ' aria-current="true"' : ''}>
          ${escape(label)}${later ? `<small>Lv ${JOB_PLANNING_LEVELS[rank]}+</small>` : ''}</button>`).join('')}</div>`).join('') ||
      '<p class="hint">No matching classes.</p>';
    results.scrollTop = 0;
    positionJobPicker();
  }

  function setTier(value) {
    tier = value;
    for (const button of tiers) button.setAttribute('aria-pressed', String((button.dataset.tier === '' ? null : Number(button.dataset.tier)) === value));
    showResults();
  }

  function applyLevelFilter() {
    // Keep the tier button for an existing late-game choice; the list still
    // hides its peers until the row reaches the cutoff or the user overrides it.
    const selectedTier = DATA.jobs[row.job]?.tier;
    const hide = (rank) => !allLevels.checked && lateJobTier(rank) && row.level < JOB_PLANNING_LEVELS[rank] && rank !== selectedTier;
    for (const button of tiers) button.hidden = hide(Number(button.dataset.tier));
    setTier(hide(tier) ? null : tier);
  }

  for (const button of document.querySelectorAll('#path [data-job-row]')) {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      if (trigger === button && picker.matches(':popover-open')) {
        picker.hidePopover();
        return;
      }
      // Reusing one popover keeps the search and tier controls out of the table layout.
      if (picker.matches(':popover-open')) picker.hidePopover();
      trigger = button;
      row = path[button.dataset.jobRow];
      $('#job-picker-title').textContent = `Classes for Lv ${row.level}`;
      search.value = '';
      allLevels.checked = false;
      tier = null;
      applyLevelFilter();
      picker.showPopover({ source: button });
      positionJobPicker();
      search.focus({ preventScroll: true });
    });
  }
  function positionJobPicker() {
    if (!picker.matches(':popover-open')) return;
    const { left, top, bottom } = trigger.getBoundingClientRect();
    if (bottom < 0 || top > window.innerHeight) {
      picker.hidePopover();
      return;
    }
    // Flip above a row near the viewport bottom and keep the result list scrollable.
    const gap = 6, below = window.innerHeight - bottom - 2 * gap, above = top - 2 * gap;
    const flip = below < 300 && above > below;
    picker.style.maxHeight = `${Math.max(0, Math.min(380, flip ? above : below))}px`;
    picker.style.left = `${Math.max(gap, Math.min(left, window.innerWidth - picker.offsetWidth - gap))}px`;
    picker.style.top = `${flip ? top - picker.offsetHeight - gap : bottom + gap}px`;
  }
  // Only an open picker needs scroll and resize events; detach on close or rerender.
  let positioning;
  picker.addEventListener('beforetoggle', (event) => {
    positioning?.abort();
    if (event.newState !== 'open') return;
    positioning = new AbortController();
    const options = { signal: positioning.signal };
    window.addEventListener('resize', positionJobPicker, options);
    window.addEventListener('scroll', positionJobPicker, options);
  });

  search.addEventListener('input', showResults);
  allLevels.addEventListener('change', applyLevelFilter);
  for (const button of tiers) button.addEventListener('click', () => setTier(button.dataset.tier === '' ? null : Number(button.dataset.tier)));
  results.addEventListener('click', (event) => {
    const option = event.target.closest('[data-job]');
    if (!option) return;
    const key = trigger.dataset.jobRow;
    picker.hidePopover();
    // Selecting the existing class must not turn a save-derived row into a user edit.
    if (String(row.job) !== option.dataset.job) edit(row, 'job', option.dataset.job);
    $(`#path [data-job-row="${key}"]`)?.focus({ preventScroll: true });
  });
  picker.addEventListener('keydown', (event) => {
    // Chromium's search input uses Escape to clear its text; close the picker instead.
    if (event.key === 'Escape') {
      event.preventDefault();
      picker.hidePopover();
      trigger.focus({ preventScroll: true });
      return;
    }
    const options = [...results.querySelectorAll('[data-job]')];
    if (event.key === 'Enter' && event.target === search && options.length === 1) {
      event.preventDefault();
      options[0].click();
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key) && (event.target === search || options.includes(event.target))) {
      event.preventDefault();
      const index = options.indexOf(event.target);
      const next = index < 0 ? (event.key === 'ArrowDown' ? options[0] : options.at(-1)) : options[index + (event.key === 'ArrowDown' ? 1 : -1)] ?? search;
      next?.focus();
    }
  });
}

// Only what the user entered is stored, per character; everything else is
// recomputed from the loaded saves each time.
const storageKey = (person) => `fefw-growth-tool:v2:${person}`;
const loadSetup = (unit) => ({
  user: [], join: null, part3From: null,
  ...JSON.parse(localStorage.getItem(storageKey(unit.person)) || '{}'),
});
// Luck-view method, one choice for all characters.
const METHOD_KEY = 'fefw-growth-tool:method';
const method = () => (typeof localStorage !== 'undefined' && localStorage.getItem(METHOD_KEY)) || 'exact';
// Luck-view level, one choice for all characters and saves: 'current' or a level number.
const LUCK_KEY = 'fefw-growth-tool:luck-level';
const luckChoice = () => (typeof localStorage !== 'undefined' && localStorage.getItem(LUCK_KEY)) || 'current';
// The last fixed level, kept while the current level is selected so switching back restores it.
const LUCK_FIXED_KEY = 'fefw-growth-tool:luck-fixed-level';
const lastFixedLevel = () => Number(localStorage.getItem(LUCK_FIXED_KEY)) || (luckChoice() !== 'current' ? Number(luckChoice()) : 0);
// Future level-ups stay hidden until asked for: the table, luck at a future level and
// the exports. One choice for everyone, off by default.
const FUTURE_KEY = 'fefw-growth-tool:show-future';
const showFuture = () => localStorage.getItem(FUTURE_KEY) === '1';
// Forecast end level, also one choice for everyone; at least one level above the unit's.
const TARGET_KEY = 'fefw-growth-tool:forecast-to';
const forecastTo = (unit) => Math.min(99, Math.max(unit.level + 1, Number(localStorage.getItem(TARGET_KEY)) || unit.level + 15));
const saveSetup = (unit, setup) => localStorage.setItem(storageKey(unit.person), JSON.stringify(setup));

// The person's unit in every loaded save, once per distinct state (an archive holds
// many identical copies of the same save).
function snapshotsOf(person) {
  const seen = new Set(), out = [];
  for (const f of files) {
    for (const u of f.units) {
      if (u.person !== person) continue;
      // Class is part of the state: changing class to one already certified uses no seed step.
      const key = `${u.level}:${u.seed}:${u.gained}:${u.job}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...u, file: f.name, part: f.part });
    }
  }
  return out;
}

const isSaveName = (name) => name === 'Auto' || /^(Chapter|Route)_/.test(name);

// How to list the last opened files again: a chosen folder is walked anew, so a
// reread also sees saves added since; dropped or picked files are reused as given.
let relist = null;

// list: [{ path, file }] from any of the three ways of opening. Saves already read
// before (same path, size and modification time) come from the cache; fresh=true
// clears the cache and reads everything.
async function openFiles(list, fresh = false, again = () => list) {
  relist = again;
  const candidates = list.filter(({ path }) => isSaveName(path.split('/').pop()));
  $('#file').textContent = `Checking ${candidates.length} saves against earlier reads…`;
  if (fresh) await clearCache();
  const cached = await loadCache();
  const added = [];
  files = [];
  let skipped = list.length - candidates.length, read = 0;
  const unreadable = [];
  const misses = candidates.filter(({ path, file }) => !cached.has(cacheKey(path, file)));
  for (const { path, file } of candidates) {
    const key = cacheKey(path, file);
    // Cached per save: its units and the story part from its uncompressed header.
    let entry = cached.get(key);
    if (entry === undefined) {
      if (read % 25 === 0) {
        $('#file').textContent = `Reading new saves: ${read} of ${misses.length} (${candidates.length - misses.length} already read before)…`;
        await new Promise((resolve) => setTimeout(resolve));
      }
      read++;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        entry = { units: readUnits(decompressSave(bytes)), ...headerInfo(bytes) };
      } catch (err) {
        // Remembered so it isn't retried; the reason is kept for the warning.
        entry = { error: err.message };
      }
      added.push([key, entry]);
    }
    if (entry && !entry.error) files.push({ name: path, time: file.lastModified, part: entry.part, difficulty: entry.difficulty, units: entry.units.filter((u) => DATA.persons[u.person]) });
    else unreadable.push({ path, error: entry?.error ?? 'unreadable' });
  }
  await storeCache(added);
  $('#reread').hidden = false;
  if (!files.length) throw new Error('None of the selected files is a save with units.');
  files.sort((a, b) => a.name.localeCompare(b.name));
  // Current-save choices: every Auto (one per slot folder), newest first; all saves if there's no Auto.
  const autos = files.filter((f) => f.name.split('/').pop() === 'Auto');
  const choices = (autos.length ? autos : files).slice().sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
  // An Auto is named by its slot folder.
  const label = (f) => `${f.name.split('/').length > 1 ? f.name.split('/').slice(-2, -1)[0] : f.name} · ${new Date(f.time).toLocaleString()}`;
  const text = (f) => (autos.length ? label(f) : f.name);
  $('#file').innerHTML = `${files.length} save file(s)${skipped ? `, ${skipped} other file(s) skipped` : ''} (${read} read now, ${candidates.length - read} from earlier).
    ${unreadable.length ? `<details class="warn"><summary>${unreadable.length} save file(s) couldn't be read and are left out</summary><ul>${
      unreadable.map((u) => `<li>${escape(u.path)}: ${escape(u.error)}</li>`).join('')}</ul></details>` : ''}
    Current save: <input id="saveFilter" placeholder="filter, e.g. kai 1-5 base" size="24"> <select id="current"></select> <span id="saveCount" class="hint"></span>`;
  // Every word of the filter must appear in the save's name (any case, any order).
  const fill = () => {
    const words = $('#saveFilter').value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = choices.filter((f) => words.every((w) => text(f).toLowerCase().includes(w)));
    const selected = currentFile;
    $('#current').innerHTML = shown.map((f) => `<option value="${files.indexOf(f)}"${f === selected ? ' selected' : ''}>${escape(text(f))}</option>`).join('');
    $('#saveCount').textContent = words.length ? `${shown.length} of ${choices.length}` : '';
    // The filter only narrows the list; pick a match if the current save was filtered out.
    if (shown.length && !shown.includes(selected)) showFile(shown[0]);
  };
  $('#saveFilter').addEventListener('input', fill);
  $('#current').addEventListener('change', (e) => showFile(files[e.target.value]));
  currentFile = choices[0];
  fill();
  showFile(choices[0]);
}

// ---------- opening: file inputs, drag and drop, folder access ----------

const fromInput = (input) => [...input.files].map((file) => ({ path: file.webkitRelativePath || file.name, file }));

// Drag and drop: walk dropped folders through the entry API.
async function fromDrop(items) {
  const out = [];
  const readAll = (reader) => new Promise((resolve, reject) => {
    const all = [];
    const next = () => reader.readEntries((batch) => { if (!batch.length) resolve(all); else { all.push(...batch); next(); } }, reject);
    next();
  });
  const walk = async (entry) => {
    if (entry.isFile) {
      if (!isSaveName(entry.name)) return;
      out.push({ path: entry.fullPath.replace(/^\//, ''), file: await new Promise((resolve, reject) => entry.file(resolve, reject)) });
    } else if (entry.isDirectory) {
      const children = await readAll(entry.createReader());
      await Promise.all(children.filter((c) => c.isFile).map(walk));
      listing(out.length);
      for (const child of children.filter((c) => c.isDirectory)) await walk(child);
    }
  };
  listing(0);
  for (const entry of [...items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean)) await walk(entry);
  return out;
}

const listing = (count) => { $('#file').textContent = `Listing files: ${count}…`; };

// Folder access API: walk a directory handle. Files in one folder are opened in
// parallel, and progress shows while listing a large archive.
async function fromHandle(dir) {
  const out = [];
  const walk = async (handle, prefix) => {
    const files = [], dirs = [];
    for await (const [name, child] of handle.entries()) (child.kind === 'file' ? files : dirs).push([name, child]);
    // Only save files are needed; skipping the rest saves opening them.
    const wanted = files.filter(([name]) => isSaveName(name));
    out.push(...await Promise.all(wanted.map(async ([name, child]) => ({ path: `${prefix}${name}`, file: await child.getFile() }))));
    listing(out.length);
    for (const [name, child] of dirs) await walk(child, `${prefix}${name}/`);
  };
  listing(0);
  await walk(dir, `${dir.name}/`);
  return out;
}

// Browser storage: the last chosen folder (so it can be reopened next time) and the
// units already parsed from each save.
const openDb = () => new Promise((resolve, reject) => {
  const open = indexedDB.open('fefw-growth-tool', 2);
  open.onupgradeneeded = () => {
    for (const name of ['handles', 'units']) if (!open.result.objectStoreNames.contains(name)) open.result.createObjectStore(name);
  };
  open.onerror = () => reject(open.error);
  open.onsuccess = () => resolve(open.result);
});
const withStore = (store, mode, fn) => openDb().then((db) => new Promise((resolve, reject) => {
  const tx = db.transaction(store, mode);
  const result = fn(tx.objectStore(store));
  tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
  tx.onerror = () => reject(tx.error);
}));
const saveHandle = (dir) => withStore('handles', 'readwrite', (s) => s.put(dir, 'last')).catch(() => {});
const lastHandle = () => withStore('handles', 'readonly', (s) => s.get('last')).catch(() => null);

// Cache keys carry the tool version, so a new build never reuses old parse results.
const TOOL_VERSION = (typeof window !== 'undefined' && window.TOOL_VERSION) || 'dev';
const cacheKey = (path, file) => `${TOOL_VERSION}|${path}|${file.size}|${file.lastModified}`;

async function loadCache() {
  try {
    const [keys, values] = await Promise.all([
      withStore('units', 'readonly', (s) => s.getAllKeys()),
      withStore('units', 'readonly', (s) => s.getAll()),
    ]);
    const map = new Map();
    // Entries from other builds are dropped.
    const stale = keys.filter((k) => !k.startsWith(`${TOOL_VERSION}|`));
    keys.forEach((k, i) => { if (k.startsWith(`${TOOL_VERSION}|`)) map.set(k, values[i]); });
    if (stale.length) await withStore('units', 'readwrite', (s) => { for (const k of stale) s.delete(k); });
    return map;
  } catch {
    return new Map();
  }
}

const storeCache = (entries) => (entries.length
  ? withStore('units', 'readwrite', (s) => { for (const [k, v] of entries) s.put(v, k); }).catch(() => {})
  : Promise.resolve());
const clearCache = () => withStore('units', 'readwrite', (s) => s.clear()).catch(() => {});

async function openHandle(dir) {
  if ((await dir.queryPermission({ mode: 'read' })) !== 'granted' && (await dir.requestPermission({ mode: 'read' })) !== 'granted') return;
  // Remember the folder only once it can be listed, so a failed pick keeps the last working one.
  try {
    await dir.entries().next();
  } catch (err) {
    if (err.name !== 'NotFoundError') throw err;
    throw new Error(`Can't open "${dir.name}". It may have been moved or deleted, or it may be a link to another folder, which the browser can't open. Choose the real folder instead.`);
  }
  await saveHandle(dir);
  showReopen(dir);
  await openFiles(await fromHandle(dir), false, () => fromHandle(dir));
}

let lastDir = null;
function showReopen(dir) {
  if (!dir) return;
  lastDir = dir;
  $('#reopen').innerHTML = `<button id="reopenButton">Reopen ${escape(dir.name)}</button>`;
  $('#reopenButton').addEventListener('click', () => openHandle(dir).catch(fail));
}

// Start the picker in the last opened folder. Chrome's own memory (the id) works for the hosted
// page but not for a copy opened from disk, so name the folder too.
const pickFolder = () => window.showDirectoryPicker({ id: 'fefw-saves', mode: 'read', ...(lastDir && { startIn: lastDir }) });

const fail = (err) => { $('#file').textContent = err.message; };

function showFile(file) {
  currentFile = file;
  const units = shownUnits = file.units.filter((u) => u.player !== false);
  $('#units').innerHTML = `<table><tr><th>Unit</th><th>Class</th><th>Lv</th>${SHOW.map((i) => `<th>${STATS[i]}</th>`).join('')}</tr>${
    units.map((u, k) => `<tr class="unit" data-k="${k}"><td>${unitName(u)}</td><td>${escape(displayJobName(u.job, DATA.persons[u.person]))}</td><td>${u.level}</td>${
      SHOW.map((i) => `<td>${statsOf(u)[i] + (DATA.persons[u.person].grade?.[file.difficulty ?? 1]?.[i] ?? 0)}</td>`).join('')}</tr>`).join('')}</table>`;
  for (const row of document.querySelectorAll('tr.unit')) row.addEventListener('click', () => select(units[row.dataset.k]));
  const same = current && units.find((u) => u.person === current.person);
  if (same || units.length) select(same || units[0]); else $('#unit').innerHTML = '';
}

function select(unit) {
  current = unit;
  for (const row of document.querySelectorAll('tr.unit')) row.classList.toggle('selected', shownUnits[row.dataset.k] === unit);
  render();
}

const SOURCES = {
  seen: 'seen in a save',
  inferred: 'inferred from the saves',
  ambiguous: 'ambiguous, please check',
  assumed: 'assumed, please check',
  data: "from the game's data",
  earliest: 'earliest loaded save',
  user: 'entered by you',
};

function render() {
  // Close first so the popover releases its window listeners before its row is replaced.
  $('#job-picker:popover-open')?.hidePopover();
  const unit = current, setup = loadSetup(unit), person = DATA.persons[unit.person];
  const className = (id) => escape(displayJobName(id, person));
  const snapshots = snapshotsOf(unit.person);
  // Story part for each level-up: past ones from the save made right after them
  // (the earliest timeline save above that level), future ones from the current save,
  // unless the user expects Part 3 from a given level.
  const currentPart = currentFile.part ?? 0;
  // The character's difficulty adjustment, added to every stat the game shows; internal
  // stats stay without it, as the save stores them.
  const difficulty = currentFile.difficulty ?? 1;
  setup.gradeBonus = STATS.map((_, i) => person.grade?.[difficulty]?.[i] ?? 0);
  const show = (stats) => stats.map((v, i) => v + setup.gradeBonus[i]);
  const gradeNote = setup.gradeBonus.some(Boolean)
    ? `Stats include ${unitName(unit)}'s ${['Normal', 'Hard', 'Lunatic'][difficulty] ?? ''} difficulty adjustment: ${SHOW.filter((i) => setup.gradeBonus[i]).map((i) => `${STATS[i]} ${setup.gradeBonus[i] > 0 ? '+' : ''}${setup.gradeBonus[i]}`).join(', ')}.`
    : '';
  const timeline = timelineOf(snapshots, unit);
  // Mount for each level-up: past ones from the latest save at or before that level,
  // future ones the current mount and bond.
  const mountSource = (level) => (level >= unit.level ? unit : [...timeline].reverse().find((s) => s.level <= level) ?? unit);
  setup.mountAt = (level, job) => mountGrowth(person, job, mountSource(level).mount);
  // The mount giving a bonus at a level, as the exports name it, or null.
  const mountOf = (level, jobId) => {
    const mount = mountSource(level).mount;
    if (!mountGrowth(person, DATA.jobs[jobId], mount)) return null;
    const bond = mount.bonds[person.index] ?? 0;
    return { id: mount.id, name: DATA.mounts[mount.id].name, level: Math.max(1, DATA.bondThresholds.filter((t) => t <= bond).length) };
  };
  setup.part3At = (level) => {
    if (level >= unit.level) return currentPart >= 3 || (setup.part3From != null && level >= setup.part3From);
    return ((timeline.find((s) => s.level > level)?.part) ?? currentPart) >= 3;
  };
  // Only saves on this unit's own timeline: an archive can hold other runs too.
  const join = joinFor(person, timeline, setup);
  const path = pathFor(person, snapshots, unit, setup, join);
  // Level the luck view assesses: current by default, or a chosen past/future level.
  const luckFixed = luckChoice() !== 'current';
  const futureOn = showFuture();
  // A remembered level above this unit's would reveal future stats.
  const luckAhead = luckFixed && Number(luckChoice()) > unit.level && !futureOn;
  const luckLevel = luckFixed && !luckAhead ? Number(luckChoice()) : unit.level;
  const warnings = [];
  if (mountedBeforeJoin(person, join.level)) warnings.push('The join levelling passes through a mounted class; its mount growth is not included yet, so the join stats may be off.');
  const mountNote = (() => {
    const m = unit.mount && DATA.mounts?.[unit.mount.id];
    if (!m || m.kind === 0) return '';
    const bond = unit.mount.bonds[person.index] ?? 0;
    const level = Math.max(1, DATA.bondThresholds.filter((t) => t <= bond).length);
    const g = mountGrowth(person, DATA.jobs[unit.job], unit.mount);
    const growth = g ? SHOW.filter((i) => g[i]).map((i) => `${STATS[i]} +${g[i]}%`).join(', ') : '';
    return `Mount: ${unit.mount.name ? `${unit.mount.name} (${m.name})` : m.name}, bond level ${level} (${bond} points). ${g ? `Growth bonus in the current class: ${growth || 'none'}.` : 'No growth bonus in the current class.'} Future level-ups assume this mount and bond.`;
  })();
  $('#unit').innerHTML = `
    <h2>${unitName(unit)} · Lv ${unit.level} ${className(unit.job)} · seed 0x${unit.seed.toString(16).padStart(8, '0')}</h2>
    <section><h3>Class path</h3>
      <p class="hint">Each row applies from the level-up at that level on. Rows below Lv ${unit.level} are history; the rest are your plan. Selecting a class sets Exam based on the loaded saves and earlier rows. You can override it; an exam uses one seed step. Editing a row makes it yours; your rows replace anything inferred at the same level.</p>
      <table id="path"><tr><th>From Lv</th><th>Class</th><th>Exam</th><th>Source</th><th></th></tr>${path.map((p, k) => `
        <tr class="${p.source}"><td><input type="number" min="1" max="99" value="${p.level}" data-k="${k}" data-f="level"></td>
        <td><button type="button" class="job-trigger" data-job-row="${k}" popovertarget="job-picker" aria-label="Class at Lv ${p.level}: ${className(p.job)}">${className(p.job)} <span aria-hidden="true">▾</span></button></td>
        <td><input type="checkbox" data-k="${k}" data-f="exam"${p.exam ? ' checked' : ''}></td>
        <td class="source">${SOURCES[p.source]}${p.note ? `<br><small>${escape(p.note)}</small>` : ''}</td>
        <td>${p.source === 'user' ? `<button data-remove="${p.level}">✕</button>` : ''}</td></tr>`).join('')}</table>
      <div id="job-picker" popover role="dialog" aria-labelledby="job-picker-title">
        <div class="job-heading"><strong id="job-picker-title"></strong><label><input id="job-all-levels" type="checkbox"> Show all levels</label></div>
        <input id="job-search" type="search" aria-label="Search classes by name" placeholder="Search by name">
        <div class="job-tiers" aria-label="Class tier" role="group">${['All', ...JOB_TIERS.slice(0, -1)].map((name, i) =>
          `<button type="button" data-tier="${i ? i - 1 : ''}" aria-pressed="false">${name}</button>`).join('')}</div>
        <div id="job-results"></div>
      </div>
      <button id="add">Add class change</button>
      <label>Part 3 from Lv <input type="number" id="part3From" min="${unit.level}" max="99" value="${setup.part3From ?? ''}" placeholder="—"></label>
      <span class="hint">Current save: Part ${currentPart}. Each level-up uses the minimum gains of the story part it happens in (${person.minGains[0]}, or ${person.minGains[1]} in Part 3): past ones from your saves, future ones from this save unless you expect Part 3 from a level.</span>
      ${mountNote ? `<p class="hint">${escape(mountNote)}</p>` : ''}
      ${hasSignOfGrowth(person) ? `<p class="hint">Mu's growth skill adds ${SIGN_OF_GROWTH}% to every growth rate; it is included.</p>` : ''}
    </section>
    <section><h3>Joining</h3>
      <label>Joined at Lv <input type="number" id="joinLevel" min="1" max="${unit.level}" value="${join.level}"></label>
      <label>as <select id="joinKind">${Object.entries(JOIN_KINDS).map(([k, v]) => `<option value="${k}"${k === join.kind ? ' selected' : ''}>${v.label}</option>`).join('')}</select></label>
      <span class="source ${join.source}">${SOURCES[join.source]}${join.note ? ` — ${escape(join.note)}` : ''}</span>
      ${setup.join ? '<button id="joinReset">Use detected</button>' : ''}
      <table><tr><th></th>${SHOW.map((i) => `<th>${STATS[i]}</th>`).join('')}</tr>
        <tr><td>${join.source === 'earliest' ? `Stats at Lv ${join.level}` : 'Join stats'}</td>${SHOW.map((i) => `<td>${show(join.stats)[i]}</td>`).join('')}</tr></table>
      ${gradeNote ? `<p class="hint">${escape(gradeNote)}</p>` : ''}
      <span class="hint">Levels before joining are filled in by the game without dice, so only level-ups after joining count for luck.</span>
    </section>
    ${warnings.map((w) => `<p class="warn">${w}</p>`).join('')}
    <section><h3>How lucky, Lv ${join.level} → ${luckLevel}
      <label><input type="radio" name="luckAt" value="current"${luckFixed ? '' : ' checked'}> at the current level</label>
      <label><input type="radio" name="luckAt" value="fixed"${luckFixed ? ' checked' : ''}> at Lv <input type="number" id="luckLevel" min="2" max="99" value="${luckFixed ? Number(luckChoice()) : lastFixedLevel() || luckLevel}"></label>
      <label>Method <select id="method">
        <option value="exact"${method() === 'exact' ? ' selected' : ''}>Exact calculation (no noise)</option>
        <option value="simulation"${method() === 'simulation' ? ' selected' : ''}>Simulation (${RUNS.toLocaleString('en')} runs, varies slightly)</option>
      </select></label>
      <button id="turam" title="${escape(WHY_TURAM)}">Open in Turam</button></h3>
      <p id="turamMsg" class="hint"></p>
      ${luckAhead ? `<p class="hint">Lv ${Number(luckChoice())} is still ahead, so this shows the current level. Turn on "Show future level-ups" below to see it.</p>` : ''}
      <div id="luck"></div></section>
    <section><h3>Level-ups
      <label><input type="checkbox" id="showFuture"${futureOn ? ' checked' : ''}> Show future level-ups</label>
      ${futureOn ? `<label>to Lv <input type="number" id="target" min="${unit.level + 1}" max="99" value="${forecastTo(unit)}"></label>` : ''}
      <button id="feforge" title="${escape(WHY_FEFORGE)}">Save FE Forge file</button></h3>
      <p id="exportMsg" class="hint"></p>
      <div id="forecast"></div></section>`;

  const update = (fn) => { fn(setup); saveSetup(unit, setup); render(); };
  // Editing any row stores it as the user's row (replacing an inferred one at that level).
  const editPath = (row, field, value) => update((s) => {
    const edited = { level: row.level, job: row.job, exam: !!row.exam, [field]: value };
    // Choose a default only on class selection; other edits leave the checkbox alone.
    if (field === 'job') edited.exam = examDefault(value, row.level, unit, timeline, path);
    s.user = s.user.filter((r) => r.level !== row.level && r.level !== edited.level);
    s.user.push(edited);
  });
  bindJobPicker(person, path, editPath);
  for (const el of document.querySelectorAll('#path [data-f]')) {
    el.addEventListener('change', () => editPath(path[el.dataset.k], el.dataset.f, el.type === 'checkbox' ? el.checked : Number(el.value)));
  }
  for (const el of document.querySelectorAll('[data-remove]')) {
    el.addEventListener('click', () => update((s) => { s.user = s.user.filter((r) => r.level !== Number(el.dataset.remove)); }));
  }
  $('#add').addEventListener('click', () => update((s) => {
    // Default to Lv 5 or later for a new class change. Start at the current
    // level when possible, but put the new row after any existing path rows.
    const level = Math.min(99, Math.max(5, unit.level, ...path.map((r) => r.level + 1), ...s.user.map((r) => r.level + 1)));
    s.user = s.user.filter((r) => r.level !== level);
    s.user.push({ level, job: String(unit.job), exam: false });
  }));
  $('#joinLevel').addEventListener('change', (e) => update((s) => { s.join = { level: Number(e.target.value), kind: join.kind }; }));
  $('#joinKind').addEventListener('change', (e) => update((s) => { s.join = { level: join.level, kind: e.target.value }; }));
  $('#joinReset')?.addEventListener('click', () => update((s) => { s.join = null; }));
  $('#part3From').addEventListener('change', (e) => update((s) => { s.part3From = e.target.value === '' ? null : Number(e.target.value); }));
  $('#method').addEventListener('change', (e) => { localStorage.setItem(METHOD_KEY, e.target.value); render(); });
  $('#showFuture').addEventListener('change', (e) => { localStorage.setItem(FUTURE_KEY, e.target.checked ? '1' : '0'); render(); });
  $('#target')?.addEventListener('change', (e) => { localStorage.setItem(TARGET_KEY, e.target.value); render(); });
  // The luck level is remembered for all characters and saves, not per character.
  const setLuck = (value) => {
    localStorage.setItem(LUCK_KEY, value);
    if (value !== 'current') localStorage.setItem(LUCK_FIXED_KEY, value);
    render();
  };
  for (const el of document.querySelectorAll('input[name=luckAt]')) {
    el.addEventListener('change', () => setLuck(el.value === 'current' ? 'current' : $('#luckLevel').value));
  }
  $('#luckLevel').addEventListener('change', (e) => setLuck(e.target.value));

  const at = luckLevel > join.level ? statsAtLevel(unit, setup, path, snapshots, luckLevel) : null;
  if (luckLevel <= join.level) {
    $('#luck').textContent = 'No random level-ups since joining yet.';
  } else if (!at) {
    $('#luck').textContent = `Your stats at Lv ${luckLevel} aren't known: no loaded save holds that level, and past stats can't be worked out backward from a later save. Pick the current level, a future level, or a level from Lv ${pastLevelUps(unit, setup, path, snapshots).from} on.`;
  } else {
    const actual = at.stats;
    const exact = method() === 'exact';
    const dist = exact ? exactDistribution(unit, setup, path, join, luckLevel) : distribution(unit, setup, path, join, luckLevel);
    const levels = luckLevel - join.level;
    const gained = actual.reduce((s, v) => s + v, 0) - join.stats.reduce((s, v) => s + v, 0);
    const overall = percentile(dist.total, gained);
    // Percentile shading, on unless turned off below the table.
    const colour = localStorage.getItem(COLOUR_KEY) !== '0';
    const shade = (mid) => (colour ? pctStyle(mid) : '');
    $('#luck').innerHTML = `
      <p class="hint">Stats at Lv ${luckLevel}: ${escape(at.note)}.${at.source === 'forecast' ? ' For a future level this shows how lucky the rolls your seed has already fixed will be.' : ''}</p>
      <p class="overall">Overall: <b class="pct" style="${shade(overall.mid)}">${rankText(overall)}</b> · ${(gained / levels).toFixed(2)} gains per level (expected ${(dist.total.mean / levels).toFixed(2)})</p>
      <p class="hint">Overall compares the total of all stat gains since joining. Percentages count results that tie with yours as half.</p>
      ${exact && dist.floorReachable.length ? `<p class="warn">An exam's class minimum can raise ${dist.floorReachable.map((i) => STATS[i]).join(', ')} in this range. The exact calculation applies it to each stat, but Overall doesn't include those raises; the simulation does.</p>` : ''}
      ${exact && dist.capReachable.length ? `<p class="warn">${dist.capReachable.map((i) => STATS[i]).join(', ')} can reach the cap in this range. The exact calculation caps the end value but doesn't model how a capped stat changes the other rolls; the simulation does.</p>` : ''}
      <table><tr><th>Stat</th><th>Yours</th><th>Average</th><th>Middle 50%</th><th>Percentile</th><th>Below yours</th><th>Same</th></tr>${
      SHOW.map((i) => {
        const d = dist.stats[i], p = percentile(d, actual[i]);
        const b = setup.gradeBonus[i];
        return `<tr style="${shade(p.mid)}"><td>${STATS[i]}</td><td>${actual[i] + b}</td><td>${(d.mean + b).toFixed(2)}</td><td>${d.low + b}–${d.high + b}</td><td>${rankText(p)}</td><td>${shareText(p.below, p.same + p.above, p.runs)}</td><td>${shareText(p.same, p.below + p.above, p.runs)}</td></tr>`;
      }).join('')}</table>
      <label><input type="checkbox" id="colour"${colour ? ' checked' : ''}> Colour by percentile</label>`;
    $('#colour').addEventListener('change', (e) => { localStorage.setItem(COLOUR_KEY, e.target.checked ? '1' : '0'); render(); });
  }

  // Past level-ups replayed from the earliest loaded save on this timeline, then the
  // future from the current save's seed.
  const past = pastLevelUps(unit, setup, path, snapshots);
  const future = futureOn ? forecast(unit, setup, path, forecastTo(unit)) : [];
  const seedHex = (s) => `0x${s.toString(16).padStart(8, '0')}`;
  // Gains are shown by colour (stronger for 2+); the "+n" text is optional. Each stat
  // cell's tooltip explains the roll; the roll view shows the roll itself.
  // What each stat cell shows, each part switched by its own checkbox under the table.
  const part = (key, fallback) => (localStorage.getItem(`${CELL_KEY}:${key}`) ?? fallback) === '1';
  const showStats = part('stats', '1'), showGains = part('gains', localStorage.getItem(GAINS_KEY) ?? '0');
  const showRolls = part('rolls', '0'), showGrowth = part('growth', '0');
  const fmt = (x) => x.toFixed(2);
  const tip = (r, i) => {
    const d = r.detail?.[i], value = show(r.stats)[i], gain = r.gains[i];
    const lines = [`${STATS[i]}: ${value}${gain ? ` (+${gain})` : ''}`];
    if (!d) return lines.join('\n');
    lines.push(`growth: ${d.rate}%`);
    if (d.capped) lines.push('at its cap: no roll');
    else if (d.rate < 1) lines.push('no growth: no roll');
    else {
      if (d.guaranteed) lines.push(`+${d.guaranteed} guaranteed by growth of 100% or more`);
      const rolls = d.rolls.filter((x) => x !== undefined);
      if (rolls.length) lines.push(`roll: ${fmt(rolls.at(-1))} (rises below ${d.chance})`);
      if (rolls.length > 1) lines.push(`level rolled ${rolls.length} times to reach the minimum of ${r.min} gains; earlier rolls: ${rolls.slice(0, -1).map(fmt).join(', ')}`);
      if (d.picked) lines.push('raised by the pick that tops a level up to the minimum gains');
    }
    return lines.join('\n');
  };
  // Green for a roll under the growth, red over it; the further from the growth, the
  // stronger (20 points away or more is full strength). A stat raised only by the
  // minimum-gain pick stays red-ish for its failed roll and is marked ★.
  const rollStyle = (d) => {
    const roll = d?.rolls.filter((x) => x !== undefined).at(-1);
    if (!d || d.capped || roll === undefined) return d?.guaranteed ? 'background: rgba(40, 160, 70, 0.55)' : '';
    const margin = d.chance - roll, a = (0.12 + 0.48 * Math.min(1, Math.abs(margin) / 20)).toFixed(2);
    return margin > 0 ? `background: rgba(40, 160, 70, ${a})` : `background: rgba(210, 50, 50, ${a})`;
  };
  const rollText = (d) => {
    if (!d || d.capped) return 'cap';
    const roll = d.rolls.filter((x) => x !== undefined).at(-1);
    if (roll === undefined) return d.guaranteed ? 'sure' : '\u2014';
    return `${Math.floor(roll)}${d.picked ? '\u2605' : ''}`;
  };
  const statCell = (r, i) => {
    const gain = r.gains[i], d = r.detail?.[i];
    // With rolls shown, colour says whether the roll succeeded, paler the closer it was
    // to the growth; otherwise it shades the gain.
    const cls = showRolls ? '' : gain > 1 ? 'up2' : gain ? 'up' : '';
    const style = showRolls ? rollStyle(d) : '';
    const bits = [];
    if (showStats) bits.push(String(show(r.stats)[i]));
    if (showGains && gain) bits.push(`<small>+${gain}</small>`);
    if (showRolls) bits.push(`<small>${rollText(d)}${showGrowth && d?.chance >= 1 ? `/${d.chance}` : ''}</small>`);
    else if (showGrowth && d) bits.push(`<small>${d.rate}%</small>`);
    return `<td${cls ? ` class="${cls}"` : ''}${style ? ` style="${style}"` : ''} title="${escape(tip(r, i))}">${bits.join(' ')}</td>`;
  };
  const examCell = (r, i) => (r.gains?.[i]
    ? `<td class="${r.gains[i] > 1 ? 'up2' : 'up'}" title="${escape(`${STATS[i]}: ${show(r.stats)[i]} (+${r.gains[i]})\nraised to the class minimum`)}">${show(r.stats)[i]}${showGains ? ` <small>+${r.gains[i]}</small>` : ''}</td>`
    : '<td></td>');
  const rowHtml = (r, kind) => (r.exam
    ? `<tr class="exam ${kind}"><td>${r.level}</td><td>Exam: ${className(r.job)}</td>${SHOW.map((i) => examCell(r, i)).join('')}<td>${seedHex(r.seed)}</td></tr>`
    : `<tr class="${kind}"><td>${r.level}\u2192${r.level + 1}</td><td>${className(r.job)}</td>${SHOW.map((i) => statCell(r, i)).join('')}<td>${seedHex(r.seed)}</td></tr>`);
  const pastNote = past.rows.length
    ? `<p class="hint">Past level-ups are replayed from ${escape(past.file)} (Lv ${past.from}), the earliest loaded save on this timeline.${past.from > join.level ? ` Level-ups from Lv ${join.level} to ${past.from} aren't shown: no loaded save covers them.` : ''}</p>${past.matches ? '' : '<p class="warn">The replay doesn\'t reproduce your current save, so the class path or exams between those saves are wrong. Check the class path rows above.</p>'}`
    : (unit.level > join.level ? `<p class="hint">No past level-ups to show: no loaded save on this timeline is earlier than the current one.</p>` : '');
  const nothing = !past.rows.length && !future.length;
  $('#forecast').innerHTML = nothing ? pastNote || '<p class="hint">No level-ups yet.</p>' : `${pastNote}<table><tr><th>Lv</th><th>Class</th>${SHOW.map((i) => `<th>${STATS[i]}</th>`).join('')}<th>Seed before</th></tr>${
    past.rows.map((r) => rowHtml(r, 'past')).join('')}${
    past.rows.length && future.length ? `<tr class="now"><td colspan="${SHOW.length + 3}">Now: Lv ${unit.level} (current save)</td></tr>` : ''}${
    future.map((r) => rowHtml(r, 'future')).join('')}</table>
    <span class="hint">Show in cells:</span>
    ${[['stats', 'stats', showStats], ['gains', 'gains (+1)', showGains], ['rolls', 'rolls', showRolls], ['growth', 'growth', showGrowth]].map(([k, label, on]) =>
      `<label><input type="checkbox" class="cellPart" data-k="${k}"${on ? ' checked' : ''}> ${label}</label>`).join('')}
    ${showRolls ? '<p class="hint">Rolls run 0\u201399; a stat rises when its roll is below its growth. Green rolls were under it, red over it; the paler, the closer the call. \u2605 marks a stat raised by the pick that tops a level up to the minimum gains; \u201csure\u201d means growth of 100% or more needed no roll. Hover a cell for the details.</p>' : ''}`;
  for (const el of document.querySelectorAll('input.cellPart')) {
    el.addEventListener('change', () => { localStorage.setItem(`${CELL_KEY}:${el.dataset.k}`, el.checked ? '1' : '0'); render(); });
  }

  // Exports. Turam assesses the luck view's level; FE Forge gets the rows shown above.
  const say = (el, text, warn = false) => { el.textContent = text; el.className = warn ? 'warn' : 'hint'; };
  $('#turam').addEventListener('click', () => {
    try {
      if (!at) throw new Error(`Pick a level above the join level whose stats are known (Lv ${luckLevel} isn't).`);
      const link = buildTuramLink(unit, { ...join, stats: show(join.stats) }, path, luckLevel, show(at.stats), currentFile.name, mountOf);
      window.open(link.url, '_blank', 'noopener');
      say($('#turamMsg'), `Opened Turam for Lv ${luckLevel}.${link.exact ? '' : ` Turam has no recruitment preset matching the join stats here; it uses ${link.preset} instead, so its starting point differs.`}${
        link.lowBond.length ? ` Turam always uses bond level 5 for mount growth, higher than ${link.lowBond.join(', ')} here, so it expects more growth than the game gives.` : ''}`);
    } catch (err) { say($('#turamMsg'), err.message, true); }
  });
  $('#feforge').addEventListener('click', () => {
    try {
      if (!past.matches) throw new Error("The past replay doesn't reproduce the current save, so the exported level-ups would be wrong. Check the class path first.");
      const last = futureOn ? forecastTo(unit) : unit.level;
      const known = past.rows.length ? { level: past.from, stats: show(past.stats) } : { level: unit.level, stats: show(statsOf(unit)) };
      // An exam taken at the current level, before this save, belongs between the past
      // and future rows; the forecast itself leaves it out because its seed step is done.
      const taken = path.find((p) => p.exam && p.level === unit.level && String(p.job) === String(unit.job));
      if (!past.rows.length && !futureOn) throw new Error('No past level-ups to export. Turn on "Show future level-ups" to export the forecast.');
      const map = buildGrowthMap(unit, known, [...past.rows, ...(taken ? [{ exam: true, level: unit.level, job: taken.job }] : []), ...future], mountOf);
      download(`${slug(unitName(unit))}-growth-map-Lv${known.level}-${last}.json`, map);
      say($('#exportMsg'), `Saved: Lv ${known.level} to ${last}, ${map.seed.sections[0].rows.length} level-ups. Load it in FE Forge's Growth Mapper with Upload JSON.`);
    } catch (err) { say($('#exportMsg'), err.message, true); }
  });
}

if (typeof document !== 'undefined') {
  $('#openFolder').addEventListener('change', (e) => { if (e.target.files.length) openFiles(fromInput(e.target)).catch(fail); });
  $('#reread').addEventListener('click', async () => {
    if (!relist) return;
    const again = relist;
    await openFiles(await again(), true, again).catch(fail);
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    fromDrop(e.dataTransfer.items).then(openFiles).catch(fail);
  });
  if (window.showDirectoryPicker) {
    $('#pickFolder').addEventListener('click', () => pickFolder().then(openHandle).catch((err) => { if (err.name !== 'AbortError') fail(err); }));
    // Reloading the page reopens the last folder by itself when Chrome still allows
  // reading it; otherwise the Reopen button asks again.
  lastHandle().then(async (dir) => {
    showReopen(dir);
    if (dir && (await dir.queryPermission({ mode: 'read' })) === 'granted') openHandle(dir).catch(fail);
  });
  } else {
    // No folder access in this browser: offer the plain folder input instead.
    $('#pickFolder').hidden = true;
    $('#fallback').hidden = false;
  }
}

if (typeof module !== 'undefined') module.exports = { generator, next, advance, levelUp, readUnits, rates, caps, forecast, distribution, inferPath, pathFor, seedSteps, autoGrow, findJoin, joinFor, exactDistribution, levelOutcomes, percentile, shareText, rankText, statsAtLevel, pastLevelUps, timelineOf, decompressSave, buildGrowthMap, buildTuramLink, readMount, mountGrowth };
