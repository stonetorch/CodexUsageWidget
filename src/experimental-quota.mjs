import { turnOrigin } from "./usage-lineage.mjs";

const CHANNELS = ["input", "cached", "output"];
const HALF_LIFE = 21 * 86400_000;
const MAX_GAP = 30 * 60_000;
const TARGET_DELTA = 5;

// Cache writes are a separately priced part of non-cached input.
export function costParts(usage, price) {
  if (!usage) return null;
  const { input_tokens: input = 0, cached_input_tokens: cached = 0,
    cache_write_input_tokens: writes = 0, output_tokens: output = 0 } = usage;
  if (![input, cached, writes, output].every((n) => Number.isSafeInteger(n) && n >= 0)
    || cached + writes > input) return null;
  return [
    ((input - cached - writes) * price.input + writes * price.cacheWrite) / 1e6,
    cached * price.cached / 1e6,
    output * price.output / 1e6,
  ];
}

export function adjustedCost(parts, factors) {
  return parts.reduce((sum, value, i) => sum + value * factors[CHANNELS[i]], 0);
}

// Each completion posts its token increment once. Concurrent streams share the
// same account snapshots, so never sum their individual percentage differences.
function timeline({ sessions, activeTurns }, prices, now, resetAt) {
  const turns = new Map();
  const events = new Map();
  const models = new Set();
  const cutoff = Date.parse(resetAt) || 0;
  for (const [id, session] of Object.entries(sessions)) {
    for (const turn of session.turns) {
      const key = turnOrigin(id, turn);
      if (!turn.inherited || !turns.has(key)) turns.set(key, { turn, model: turn.model || session.model });
    }
  }
  function event(at) {
    if (!events.has(at)) events.set(at, { at, costs: [], snapshots: [] });
    return events.get(at);
  }
  for (const { turn, model: raw } of turns.values()) {
    const model = String(raw || "unknown").trim().toLowerCase();
    const price = prices(model);
    models.add(model);
    const start = Date.parse(turn.startedAt);
    const end = Date.parse(turn.completedAt);
    if (!(end >= start && end >= cutoff && end <= now)) continue;
    const observations = turn.quotaObservations || [];
    const first = observations[0];
    const at = Date.parse(first?.startedAt ?? turn.quotaSnapshot?.at);
    const total = costParts(turn.usage, price);
    const costs = [];
    let last = at;
    let valid = turn.accountingVersion === 2 && price.known && at >= start && at <= end
      && !(turn.usageSource === "cumulative-difference" && turn.subagents?.length);
    for (const observation of observations) {
      const time = Date.parse(observation.completedAt);
      const parts = costParts(observation.usage, price);
      if (!parts || Date.parse(observation.startedAt) !== last || !(time > last && time <= end)) {
        valid = false;
        break;
      }
      costs.push({ time, parts, snapshot: observation.after, before: observation.before, start: last });
      last = time;
    }
    if (!valid) {
      // A turn with no account snapshots can still contribute its whole ledger
      // between two snapshots of another stream.
      if (price.known && total && !observations.length && turn.accountingVersion === 2
        && !(turn.usageSource === "cumulative-difference" && turn.subagents?.length)) {
        event(end).costs.push({ model, parts: total });
      } else if (model !== "codex-auto-review" || observations.length) event(end).break = true;
      continue;
    }
    const head = event(at);
    if (!first) head.snapshots.push(turn.quotaSnapshot.limits);
    // The first snapshot lacks a preceding counter. Recover its share only
    // when the ledger covers all later increments, otherwise start a new row.
    const remainder = total?.slice();
    for (const { time, parts, snapshot, before, start } of costs) {
      event(start).snapshots.push(before);
      event(time).snapshots.push(snapshot);
      event(time).costs.push({ model, parts });
      if (remainder) parts.forEach((value, i) => { remainder[i] -= value; });
    }
    if (remainder?.every((value) => value >= -1e-9) && start >= cutoff) {
      head.costs.push({ model, parts: remainder.map((value) => Math.max(0, value)) });
    } else head.break = true;
  }
  const running = Object.values(activeTurns).map((turn) => Date.parse(turn.startedAt)).filter(Number.isFinite);
  const until = Math.min(now, ...running);
  return { models, events: [...events.values()].filter(({ at }) => at >= cutoff && at <= until)
    .sort((a, b) => a.at - b.at) };
}

function rowsFor(events, minutes, now) {
  const rows = [];
  let previous;
  let row;
  let pending = [];
  function flush() {
    if (row?.costs.size) rows.push(row);
    row = null;
  }
  for (const event of events) {
    pending.push(...event.costs);
    if (!event.snapshots.length && !event.break) continue;
    const readings = event.snapshots.map((limits) => limits?.limitId === "codex"
      && [limits.primary, limits.secondary].find((w) => w?.windowDurationMins === minutes));
    const value = readings[0];
    const valid = Number.isFinite(value?.resetsAt) && value.resetsAt * 1000 >= event.at
      && Number.isFinite(value.usedPercent) && value.usedPercent >= 0 && value.usedPercent <= 100
      && readings.every((w) => w?.resetsAt === value.resetsAt && w.usedPercent === value.usedPercent);
    if (!valid || event.break || !previous || previous.reset !== value.resetsAt
      || previous.used > value.usedPercent || event.at - previous.at > MAX_GAP) {
      flush();
    } else {
      row ??= { costs: new Map(), delta: 0, intervals: 0 };
      for (const { model, parts } of pending) {
        const sum = row.costs.get(model) || [0, 0, 0];
        parts.forEach((value, i) => { sum[i] += value; });
        if (sum.some(Boolean)) row.costs.set(model, sum);
      }
      row.delta += value.usedPercent - previous.used;
      row.intervals++;
      row.weight = 2 ** ((event.at - now) / HALF_LIFE);
      if (row.delta >= TARGET_DELTA) flush();
    }
    previous = valid ? { reset: value.resetsAt, used: value.usedPercent, at: event.at } : null;
    pending = [];
  }
  flush();
  return rows;
}

function fit(rows, models) {
  let cost = 0, delta = 0;
  for (const row of rows) {
    delta += row.weight * row.delta;
    for (const parts of row.costs.values()) cost += row.weight * parts.reduce((a, b) => a + b);
  }
  const available = cost > 0 && delta >= 1 && rows.reduce((sum, row) => sum + row.delta, 0) >= 2;
  const scale = available ? delta / cost : 0;
  const factors = { input: 1, cached: 1, output: 1 };
  const coefficients = new Map([...models].map((m) => [m, 1]));
  const evidence = new Map([...models].map((m) => [m, rows.filter((r) => r.costs.has(m))]));
  // Alternating non-negative ridge regression. Model multipliers shrink to
  // the common mean. Channel corrections have a tighter unit prior. Huber
  // weights limit the influence of lagged or unrelated account consumption.
  let mean = 1;
  for (let pass = 0; available && pass < 60; pass++) {
    for (const row of rows) {
      row.predicted = 0;
      for (const [m, parts] of row.costs) {
        row.predicted += scale * coefficients.get(m) * adjustedCost(parts, factors);
      }
      row.w = row.weight * Math.min(1, 1.5 / Math.abs(row.predicted - row.delta));
    }
    function update(samples, feature, old, prior, penalty) {
      let numerator = penalty * prior, denominator = penalty;
      for (const row of samples) {
        const x = feature(row);
        numerator += row.w * x * (row.delta - row.predicted + old * x);
        denominator += row.w * x * x;
      }
      const next = Math.max(0.01, numerator / denominator);
      for (const row of samples) row.predicted += (next - old) * feature(row);
      return next;
    }
    let sum = 0, count = 0;
    for (const [m, samples] of evidence) {
      if (!samples.length) continue;
      const next = update(samples, (r) => scale * adjustedCost(r.costs.get(m), factors),
        coefficients.get(m), mean, 1);
      coefficients.set(m, next);
      sum += next;
      count++;
    }
    mean = sum / count;
    CHANNELS.forEach((channel, i) => {
      factors[channel] = update(rows, (row) => {
        let x = 0;
        for (const [m, parts] of row.costs) x += coefficients.get(m) * parts[i];
        return scale * x;
      }, factors[channel], 1, 36);
    });
  }
  function summary(samples, multiplier) {
    const effectiveSamples = samples.reduce((sum, row) => sum + row.weight, 0);
    return {
      samples: samples.length, effectiveSamples, intervals: samples.reduce((sum, r) => sum + r.intervals, 0),
      mixedSamples: samples.filter((row) => row.costs.size > 1).length,
      percentPerCostUnit: available ? scale * multiplier : null, channelWeights: factors,
      source: !available ? "unavailable" : samples.length ? "experimental" : "pooled",
      confidence: available && effectiveSamples >= 3 ? "medium" : "low",
      reason: available ? null : "insufficient-evidence",
    };
  }
  return { pooled: summary(rows, mean), model: (m) => {
    const samples = evidence.get(m) || [];
    return summary(samples, samples.length ? coefficients.get(m) : mean);
  } };
}

export function experimentalCalibration(resolved, prices, now, resetAt) {
  const { models, events } = timeline(resolved, prices, now, resetAt);
  const primary = fit(rowsFor(events, 300, now), models);
  const secondary = fit(rowsFor(events, 10080, now), models);
  return { experimental: true, primary: primary.pooled, secondary: secondary.pooled,
    models: Object.fromEntries([...models].map((m) => [m, { primary: primary.model(m), secondary: secondary.model(m) }])) };
}
