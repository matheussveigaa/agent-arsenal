const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const percentage = value => Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
const tokenFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];

function breakdown(values) {
  const entries = tokenFields.flatMap(key => tokenCount(values?.[key]) === undefined ? [] : [[key, values[key]]]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function sumBreakdowns(samples) {
  return breakdown(Object.fromEntries(tokenFields.flatMap(key => {
    const values = Array.from(samples, sample => sample?.[key]);
    return values.length && values.every(value => value !== undefined) ? [[key, values.reduce((sum, value) => sum + value, 0)]] : [];
  })));
}

const claudeBreakdown = value => breakdown({ input: wireTokens(value, ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']),
  output: value?.output_tokens, cacheRead: value?.cache_read_input_tokens, cacheWrite: value?.cache_creation_input_tokens });
const codexBreakdown = value => breakdown({ input: value?.inputTokens ?? value?.input_tokens, output: value?.outputTokens ?? value?.output_tokens,
  cacheRead: value?.cachedInputTokens ?? value?.cached_input_tokens, reasoning: value?.reasoningOutputTokens ?? value?.reasoning_output_tokens });
const agyBreakdown = value => breakdown({ input: value?.inputTokens ?? value?.input_tokens, output: value?.outputTokens ?? value?.output_tokens,
  cacheRead: value?.cachedReadTokens ?? value?.cached_read_tokens, cacheWrite: value?.cachedWriteTokens ?? value?.cached_write_tokens,
  reasoning: value?.thoughtTokens ?? value?.thought_tokens });

function sanitizeByProvider(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = {};
  let hasAny = false;
  for (const [provider, count] of Object.entries(value)) {
    if (typeof provider !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(provider)) continue;
    const valid = tokenCount(count);
    if (valid !== undefined) {
      result[provider] = valid;
      hasAny = true;
    }
  }
  return hasAny ? result : undefined;
}

// Historic turns may have reported a combined count only.
function conversationTokenTotals(previous, current, parts) {
  const hasPriorUsage = previous.total > 0;
  const input = tokenCount(parts?.input);
  const output = tokenCount(parts?.output);
  const totals = breakdown({
    input: input === undefined ? previous.totals?.input : (previous.totals?.input ?? 0) + input,
    output: output === undefined ? previous.totals?.output : (previous.totals?.output ?? 0) + output,
  });
  const totalsPartial = previous.totalsPartial || (hasPriorUsage && !previous.totals)
    || (current > 0 && (input === undefined || output === undefined));
  return { totals, totalsPartial: totalsPartial || undefined };
}

function tokenSnapshot(value) {
  const byProvider = sanitizeByProvider(value?.byProvider);
  return {
    total: tokenCount(value?.total),
    current: tokenCount(value?.current),
    nativeTotal: tokenCount(value?.nativeTotal),
    ...(breakdown(value?.breakdown) ? { breakdown: breakdown(value.breakdown) } : {}),
    ...(breakdown(value?.nativeBreakdown) ? { nativeBreakdown: breakdown(value.nativeBreakdown) } : {}),
    ...(breakdown(value?.totals) ? { totals: breakdown(value.totals) } : {}),
    ...(value?.totalsPartial === true ? { totalsPartial: true } : {}),
    ...(byProvider ? { byProvider } : {}),
  };
}

function accumulateProviderUsage(baseByProvider, providerId, delta) {
  const next = { ...(sanitizeByProvider(baseByProvider) ?? {}) };
  const validDelta = tokenCount(delta);
  if (typeof providerId === 'string' && /^[a-z0-9_-]{1,40}$/i.test(providerId) && validDelta !== undefined) {
    next[providerId] = (next[providerId] ?? 0) + validDelta;
  }
  return Object.keys(next).length ? next : undefined;
}

function claudeLimits(info) {
  if (!info || typeof info !== 'object') return [];
  const id = info.rateLimitType;
  const remaining = percentage(Number.isFinite(info.utilization) ? (1 - info.utilization) * 100
    : info.status === 'rejected' ? 0 : undefined);
  if (typeof id !== 'string' || !/^[a-z_]{1,40}$/.test(id) || remaining === undefined) return [];
  return [{ id, remaining, resetsAt: timestamp(info.resetsAt) }];
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000 ? value : undefined;
}

function parseResetTimestamp(value) {
  if (Number.isSafeInteger(value)) return timestamp(value);
  if (typeof value === 'string' && value.trim()) return timestamp(Math.floor(Date.parse(value) / 1000));
  return undefined;
}

function claudeUsagePercent(window) {
  if (!window || typeof window !== 'object') return undefined;
  const raw = Number.isFinite(window.utilization) ? window.utilization
    : Number.isFinite(window.used_percentage) ? window.used_percentage : undefined;
  const precise = Number.isFinite(window.utilization_precise) ? window.utilization_precise : undefined;
  if (raw !== undefined && raw >= 100) return 0;
  const used = precise ?? raw;
  if (used === undefined) return undefined;
  return percentage(100 - used);
}

const claudeUsageWindowKeys = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps'];

function claudeUsageLimits(payload) {
  const rateLimits = payload && typeof payload === 'object' && 'rate_limits' in payload ? payload.rate_limits : payload;
  if (!rateLimits || typeof rateLimits !== 'object' || Array.isArray(rateLimits)) return [];
  const limits = new Map();
  for (const key of claudeUsageWindowKeys) {
    const window = rateLimits[key];
    const remaining = claudeUsagePercent(window);
    if (remaining === undefined) continue;
    limits.set(key, { id: key, remaining, resetsAt: parseResetTimestamp(window.resets_at ?? window.resetsAt) });
  }
  if (Array.isArray(rateLimits.model_scoped)) {
    for (const item of rateLimits.model_scoped.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const remaining = claudeUsagePercent(item);
      if (remaining === undefined) continue;
      const displayName = typeof item.display_name === 'string' && item.display_name.trim()
        ? item.display_name.trim().slice(0, 80) : undefined;
      if (!displayName) continue;
      const slug = displayName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
      if (!slug) continue;
      const knownId = `seven_day_${slug}`;
      if (limits.has(knownId)) continue;
      const isKnown = knownId === 'seven_day_fable' || knownId === 'seven_day_opus' || knownId === 'seven_day_sonnet';
      const id = isKnown ? knownId : `claude:model:${slug}`;
      limits.set(id, {
        id,
        ...(isKnown ? {} : { name: displayName, minutes: 10080 }),
        remaining,
        resetsAt: parseResetTimestamp(item.resets_at ?? item.resetsAt),
      });
    }
  }
  const extra = rateLimits.extra_usage;
  if (extra && typeof extra === 'object' && extra.is_enabled === true) {
    const remaining = claudeUsagePercent(extra);
    if (remaining !== undefined) {
      limits.set('overage', { id: 'overage', remaining, resetsAt: parseResetTimestamp(extra.resets_at ?? extra.resetsAt) });
    }
  }
  return [...limits.values()];
}

function codexLimits(snapshot) {
  const groups = Object.values(snapshot?.rateLimitsByLimitId ?? {}).filter(group => group && typeof group === 'object');
  if (!groups.length && snapshot?.rateLimits) groups.push(snapshot.rateLimits);
  const limits = new Map();
  for (const group of groups.slice(0, 20)) {
    const rawId = group.limitId ?? 'codex';
    if (typeof rawId !== 'string' || !/^[\w-]{1,80}$/.test(rawId)) continue;
    const name = rawId === 'codex' ? undefined : (typeof group.limitName === 'string' ? group.limitName.slice(0, 80) : rawId);
    for (const slot of ['primary', 'secondary', 'individualLimit']) {
      const window = group[slot];
      const remaining = percentage(slot === 'individualLimit' && window?.limit !== 'unlimited' ? window?.remainingPercent
        : Number.isFinite(window?.usedPercent) ? 100 - window.usedPercent : undefined);
      if (remaining === undefined) continue;
      const id = `${rawId}:${slot}`;
      limits.set(id, { id, name, remaining, resetsAt: timestamp(window.resetsAt), minutes: tokenCount(window.windowDurationMins),
        monthly: slot === 'individualLimit' });
    }
  }
  return [...limits.values()];
}

function mergeLimits(previous, windows, replace = false, updatedAt = Date.now()) {
  const merged = new Map(replace ? [] : previous?.map(item => [item.id, item]));
  for (const window of windows) merged.set(window.id, { ...window, updatedAt });
  return [...merged.values()];
}

function antigravityLimits(payload) {
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, 20).flatMap((group, index) => {
    if (!Array.isArray(group?.buckets)) return [];
    const groupName = typeof group.name === 'string' && group.name.trim() ? group.name.trim().slice(0, 80) : undefined;
    return group.buckets.slice(0, 20).flatMap(bucket => {
      if (typeof bucket?.id !== 'string' || !bucket.id || !Number.isFinite(bucket.remaining_fraction)) return [];
      const window = String(bucket.window ?? '').toLowerCase();
      const minutes = /weekly|7[ _-]?(?:d|day)/.test(window) ? 10080 : /5[ _-]?(?:h|hour)/.test(window) ? 300 : undefined;
      const bucketName = typeof bucket.name === 'string' && bucket.name.trim() ? bucket.name.trim().slice(0, 80) : undefined;
      return [{ id: `agy:${index}:${bucket.id.slice(0, 80)}`, name: groupName ?? bucketName,
        remaining: percentage(bucket.remaining_fraction * 100), resetsAt: timestamp(Math.floor(Date.parse(bucket.reset_time) / 1000)), minutes }];
    });
  });
}

const claudeFields = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

function wireTokens(usage, fields) {
  const counts = fields.map(field => tokenCount(usage?.[field]));
  if (counts.every(count => count === undefined)) return undefined;
  return tokenCount(counts.reduce((sum, count) => sum + (count ?? 0), 0));
}

function antigravityTurnTokens(usage, acp = false) {
  const [total, input, output, ...extra] = acp
    ? ['totalTokens', 'inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens']
    : ['total_tokens', 'input_tokens', 'output_tokens'];
  const reported = tokenCount(usage?.[total]);
  if (reported !== undefined) return reported;
  if (tokenCount(usage?.[input]) === undefined || tokenCount(usage?.[output]) === undefined) return;
  return wireTokens(usage, [input, output, ...extra]);
}

function trackWorkerUsage(driver, { nativeTotal = undefined, resumed = false, nativeBreakdown = undefined } = {}, publish) {
  const messages = new Map();
  const streams = new Map();
  const agySteps = new Map();
  let baseline = nativeTotal ?? (resumed ? undefined : 0);
  let baselineParts = breakdown(nativeBreakdown);
  let previous;
  function notify(current, nativeTotal = undefined, parts = undefined, nativeParts = undefined) {
    if (!parts && previous?.current === current) parts = previous?.breakdown;
    const next = { current, nativeTotal, ...(parts ? { breakdown: parts } : {}), ...(nativeParts ? { nativeBreakdown: nativeParts } : {}) };
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    previous = next;
    publish(previous);
  }
  function claude(event) {
    if (event.type === 'result') {
      const reported = wireTokens(event.usage, claudeFields);
      if (reported !== undefined) notify(reported, undefined, claudeBreakdown(event.usage));
      return;
    }
    let id, usage;
    if (event.type === 'stream_event') {
      const raw = event.event;
      const stream = event.parent_tool_use_id ?? '';
      if (raw?.type === 'message_start') streams.set(stream, raw.message?.id);
      id = streams.get(stream);
      usage = raw?.type === 'message_start' ? raw.message?.usage : raw?.type === 'message_delta' ? raw.usage : undefined;
    } else if (event.type === 'assistant') {
      id = event.message?.id;
      usage = event.message?.usage;
    }
    if (typeof id !== 'string' || wireTokens(usage, claudeFields) === undefined) return;
    const counts = { ...messages.get(id) };
    for (const field of claudeFields) {
      const value = tokenCount(usage[field]);
      if (value !== undefined) counts[field] = Math.max(value, counts[field] ?? 0);
    }
    messages.set(id, counts);
    notify([...messages.values()].reduce((sum, counts) => sum + wireTokens(counts, claudeFields), 0), undefined,
      sumBreakdowns([...messages.values()].map(claudeBreakdown)));
  }
  function antigravity(event) {
    if (event.event === 'result') {
      const total = antigravityTurnTokens(event.result?.usage);
      if (total !== undefined) notify(total, undefined, agyBreakdown(event.result?.usage));
    } else if (event.event === 'usage') {
      const total = antigravityTurnTokens(event.usage);
      if (total !== undefined) notify(total, undefined, agyBreakdown(event.usage));
    } else if (event.event === 'step_update' && event.step_update?.usage) {
      const total = antigravityTurnTokens(event.step_update.usage);
      if (total === undefined) return;
      const key = Number.isSafeInteger(event.step_update.step_index) ? event.step_update.step_index : agySteps.size;
      if (total >= (agySteps.get(key)?.total ?? 0)) agySteps.set(key, { total, parts: agyBreakdown(event.step_update.usage) });
      const steps = [...agySteps.values()];
      notify(steps.reduce((sum, value) => sum + value.total, 0), undefined, sumBreakdowns(steps.map(value => value.parts)));
    }
  }
  return {
    event(event) {
      if (driver === 'claude') claude(event);
      else if (driver === 'antigravity') antigravity(event);
      else if (event.type === 'turn.completed') {
        const total = wireTokens(event.usage, ['input_tokens', 'output_tokens']);
        if (total !== undefined) this.codex(total, false, total, event.usage, event.usage);
      }
    },
    codex(total, replay = false, last = undefined, totalWire = undefined, lastWire = undefined) {
      if (tokenCount(total) === undefined) return;
      const parts = codexBreakdown(totalWire);
      const lastParts = codexBreakdown(lastWire);
      if (replay) { baseline = total; baselineParts = parts; return; }
      // Older app-servers may skip the historical snapshot on resume. The first live increment supplies the baseline.
      if (baseline === undefined && tokenCount(last) !== undefined && last <= total) baseline = total - last;
      if (baseline !== undefined && total < baseline) { baseline = 0; baselineParts = undefined; }
      baselineParts ??= baseline > 0 && total - baseline === last && parts && lastParts
        ? breakdown(Object.fromEntries(tokenFields.map(key => [key, parts[key] - lastParts[key]]))) : undefined;
      const currentParts = baseline === 0 ? parts : parts && baselineParts
        ? breakdown(Object.fromEntries(tokenFields.map(key => [key, parts[key] - baselineParts[key]]))) : undefined;
      notify(baseline === undefined ? undefined : total - baseline, total, currentParts, parts);
    },
  };
}

function createLimitRefresher({ getDriver, getInvocation, getLimits, isBlocked, isRunning, startProbe, onLimits, now = Date.now,
  cooldownMs = 55_000, failureCooldownMs = 10_000, timeoutMs = 15_000 }) {
  let lastProbe;
  let activeProbe;
  function cancel() {
    activeProbe?.kill();
    activeProbe = undefined;
  }
  function refresh(force = false) {
    const driver = getDriver();
    if (driver !== 'claude' && driver !== 'codex' && driver !== 'antigravity') return false;
    const concurrent = driver === 'antigravity' || driver === 'claude';
    const invocation = getInvocation();
    const running = isRunning();
    if (isBlocked() || (!concurrent && running)) return false;
    if (force) cancel();
    else {
      if (activeProbe) return false;
      const sameInvocation = lastProbe?.invocation === invocation;
      const failed = sameInvocation && lastProbe.failed;
      const lastUpdate = Math.max(sameInvocation ? lastProbe.at : 0,
        ...(getLimits() ?? []).map(limit => limit.updatedAt));
      if (now() - lastUpdate < (failed ? failureCooldownMs : cooldownMs)) return false;
    }
    const probeState = { invocation, at: now(), failed: false };
    lastProbe = probeState;
    const previous = getLimits();
    let received = false;
    const probe = startProbe(driver, invocation);
    activeProbe = probe;
    const timeout = setTimeout(() => probe.kill(), timeoutMs);
    probe.onLimits((windows, replace) => {
      if (getInvocation() === invocation && getLimits() === previous && (concurrent || !isRunning())) {
        received = true;
        onLimits(windows, replace);
      }
    });
    probe.onExit(() => {
      clearTimeout(timeout);
      if (!received && lastProbe === probeState) probeState.failed = true;
      if (activeProbe === probe) activeProbe = undefined;
    });
    return true;
  }
  return { refresh, cancel };
}

module.exports = { conversationTokenTotals, tokenCount, tokenSnapshot, sanitizeByProvider, accumulateProviderUsage, claudeLimits, claudeUsageLimits, codexLimits, antigravityLimits, antigravityTurnTokens, mergeLimits, trackWorkerUsage, createLimitRefresher };
