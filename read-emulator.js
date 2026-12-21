// ═══ READ-EMULATOR START ═══════════════════════════════════════════
// 这一层用 Read API（REST）+ Merkl 取数，并按查询名拼成页面原来使用的数据格式（沿用 GraphQL 时期的字段名），
// 页面其余代码不用改。GraphQL 2027-01-25 下线，2026-12-04 起前端只用这一层（字段对照见 vault「Morpho API 迁移方案.md」）。
// 不认识的查询直接报错，不会悄悄返回空数据。
// 本文件是源码；index.html 里 READ-EMULATOR START/END 之间是它的拷贝，改这里后运行 build-inline.sh 同步。

const MM_READ_API = 'https://api.morpho.org';
const MM_MERKL_API = 'https://api.merkl.xyz';

// ── 请求：限并发 20 个（Read API 每个 IP 每分钟 750 次），5xx/429 退避重试 ──
let _mmActive = 0; const _mmQueue = [];
function _mmSlot() {
  if (_mmActive < 20) { _mmActive++; return Promise.resolve(); }
  return new Promise(r => _mmQueue.push(r));
}
function _mmRelease() { const n = _mmQueue.shift(); if (n) n(); else _mmActive--; }

// tries：Merkl 奖励是可有可无的数据，只试 1 次，它出问题时不拖慢整页（失败记为「不知道」，见 rewardUnknown）
async function mmRest(path, base = MM_READ_API, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, 1500 * i));
    await _mmSlot();
    try {
      const resp = await fetch(base + path, { headers: { Accept: 'application/json' } });
      if (resp.status >= 500 || resp.status === 429) { lastErr = new Error(`Read API HTTP ${resp.status} ${path}`); continue; }
      if (!resp.ok) throw Object.assign(new Error(`Read API HTTP ${resp.status} ${path}`), { fatal: true });
      return await resp.json();
    } catch (e) {
      lastErr = e;
      if (e.fatal) throw e;
    } finally { _mmRelease(); }
  }
  throw lastErr;
}

// 带过期时间的缓存：配置类 1 小时，状态类 60 秒
const _mmCache = new Map();
function mmMemo(key, ttlMs, fn) {
  const hit = _mmCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.p;
  const p = fn().catch(e => { _mmCache.delete(key); throw e; });
  _mmCache.set(key, { at: Date.now(), p });
  return p;
}
const MM_HOUR = 3600_000, MM_MIN = 60_000;

async function mmPages(path, ttl = MM_MIN) {
  return mmMemo(`pages:${path}`, ttl, async () => {
    const out = []; let cursor = null;
    for (let i = 0; i < 50; i++) {
      const sep = path.includes('?') ? '&' : '?';
      const r = await mmRest(path + (cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ''));
      out.push(...(r.data || []));
      cursor = r.cursor || null;
      if (!cursor) break;
    }
    return out;
  });
}

function mmUnits(raw, decimals) {
  if (raw == null) return 0;
  const b = BigInt(raw), d = 10n ** BigInt(decimals);
  return Number(b / d) + Number(b % d) / Number(d);
}
const mmNum = (raw, decimals) => (raw == null ? null : mmUnits(raw, decimals));   // 接口没给就是 null，不当成 0
const mmUsd = (amount, px) => (amount == null || px == null ? null : amount * px);
const mmWad = raw => (raw == null ? 0 : mmUnits(raw, 18));
// increase_timelock → IncreaseTimelock，与 GraphQL pendingConfigs.functionName 的写法一致
const mmPascal = s => String(s || '').replace(/(^|_)([a-z])/g, (_, __, c) => c.toUpperCase());

const mmChains = () => mmMemo('chains', MM_HOUR, async () => (await mmRest('/v0/chains')).data || []);
async function mmChain(cid) {
  const c = (await mmChains()).find(x => (x.chain_id ?? x.id) === cid);
  return { id: cid, network: c?.name || String(cid) };
}
const mmToken = (cid, addr) => mmMemo(`tok:${cid}:${addr.toLowerCase()}`, MM_HOUR, async () => (await mmRest(`/v0/tokens/${cid}:${addr}`)).data);
const mmPrice = (cid, addr) => mmMemo(`px:${cid}:${addr.toLowerCase()}`, MM_MIN, async () => (await mmRest(`/v0/tokens/${cid}:${addr}/price`)).data?.price ?? null);
async function mmAsset(cid, addr) {
  if (!addr) return null;
  const [t, px] = await Promise.all([mmToken(cid, addr), mmPrice(cid, addr)]);
  return { address: addr, symbol: t?.symbol || '?', name: t?.name || t?.symbol || '', decimals: t?.decimals ?? 18, price: { usd: px } };
}
const mmListed = (kind, cid) => mmMemo(`listed:${kind}:${cid}`, 10 * MM_MIN, async () =>
  new Set((await mmPages(`/v0/${kind}?chain_ids=${cid}&limit=1000`, 10 * MM_MIN)).map(r => r.vault_address.toLowerCase())));

// ── 管理人名单（地址 → 名称），供 V2 金库的 curators 字段和 CURATORS 查询共用 ──
const mmCurators = () => mmMemo('curators', MM_HOUR, () => mmPages('/v0/curators?limit=100', MM_HOUR));
async function mmCuratorItems(curatorAddr) {
  if (!curatorAddr) return [];
  const a = curatorAddr.toLowerCase();
  return (await mmCurators())
    .filter(c => (c.addresses || []).some(x => (x.curator_address || '').toLowerCase() === a))
    .map(c => ({ name: c.name, verified: !!c.verified, image: c.image_url || null }));
}

// ── Merkl 奖励（按 Morpho 官方做法：只算正在进行、直接针对这个金库的活动）──
const mmOpps = (cid, vaultAddr) => mmMemo(`merkl:${cid}:${vaultAddr.toLowerCase()}`, 10 * MM_MIN, async () =>
  ((await mmRest(`/v4/opportunities?chainId=${cid}&explorerAddress=${vaultAddr}&campaigns=true&items=100&page=0`, MM_MERKL_API, 1)) || [])
    .filter(o => String(o.explorerAddress || '').toLowerCase() === vaultAddr.toLowerCase()));
async function mmRewards(cid, vaultAddr) {
  try {
    const opps = await mmOpps(cid, vaultAddr);
    const now = Date.now() / 1000, bySym = new Map();
    for (const o of opps) {
      for (const c of o.campaigns || []) {
        const apr = Number(c.apr || 0);
        if (!(apr > 0 && Number(c.startTimestamp) <= now && now < Number(c.endTimestamp))) continue;
        const sym = c.rewardToken?.symbol || '?';
        bySym.set(sym, (bySym.get(sym) || 0) + apr / 100);
      }
    }
    return [...bySym].map(([symbol, supplyApr]) => ({ asset: { symbol }, supplyApr }));
  } catch (e) {
    console.warn(`[merkl] ${cid}:${vaultAddr}: ${e.message}`);
    return null;   // 没查到，不等于没有奖励
  }
}
const mmRewardSum = rewards => (rewards || []).reduce((s, r) => s + r.supplyApr, 0);

// 每天的奖励年化（小数），用于收益率曲线。Merkl 每日记录取 avg，剔除 hasUntrustedContribution 的记录
async function mmRewardByDay(cid, vaultAddr) {
  try {
    return await mmMemo(`merklh:${cid}:${vaultAddr.toLowerCase()}`, MM_HOUR, async () => {
      const byDay = new Map();
      for (const o of await mmOpps(cid, vaultAddr)) {
        // Merkl 每页最多 200 条，取两页覆盖一年以上
        const recs = [];
        for (let page = 0; page < 2; page++) {
          const batch = await mmRest(`/v4/opportunities/${o.id}/apr-records?grain=DAY&items=200&page=${page}`, MM_MERKL_API, 1);
          recs.push(...(batch || []));
          if (!batch || batch.length < 200) break;
        }
        for (const r of recs) {
          if (r.hasUntrustedContribution) continue;
          const day = Math.floor(Number(r.timestamp) / 86400) * 86400;
          byDay.set(day, (byDay.get(day) || 0) + Number(r.avg || 0) / 100);
        }
      }
      return byDay;
    });
  } catch (e) { console.warn(`[merkl history] ${cid}:${vaultAddr}: ${e.message}`); return new Map(); }
}

// ── 历史价格（DefiLlama，Read API 的价格也来自它）：一个代币一次请求，按天取 ──
async function mmPriceAt(cid, addr, startTs) {
  const [now, tok] = await Promise.all([mmPrice(cid, addr), mmToken(cid, addr)]);
  const key = CHAINS[cid]?.llama;   // 链信息表在 index.html
  // 稳定币直接用现价：价格源之间 0.03% 的噪声放在几十万美元的组合上，会盖过一个月的真实收益
  if (!key || (tok?.tags || []).includes('stablecoin')) return () => now;
  const days = Math.min(400, Math.ceil((Date.now() / 1000 - startTs) / 86400) + 2);
  try {
    const pts = await mmMemo(`llama:${cid}:${addr.toLowerCase()}:${days}`, MM_HOUR, async () => {
      const r = await fetch(`https://coins.llama.fi/chart/${key}:${addr}?start=${Math.floor(startTs) - 86400}&span=${days}&period=1d`);
      if (!r.ok) throw new Error(`DefiLlama HTTP ${r.status}`);
      return (Object.values((await r.json()).coins || {})[0]?.prices || []).sort((a, b) => a.timestamp - b.timestamp);
    });
    if (!pts.length) return () => now;
    // 按「现价 ÷ DefiLlama 最新价」整体校准：只取它的涨跌走势，最后一个点与页面其他地方的现价一致
    // （例如 USDC 在 DefiLlama 是 0.9996，Read API 是 1.0000，不校准会让期末值和当前持仓差几百美元）
    const k = now != null && pts[pts.length - 1].price ? now / pts[pts.length - 1].price : 1;
    const last = pts[pts.length - 1].timestamp;
    return ts => {
      if (now != null && ts >= last - 86400) return now;   // 最近一天直接用现价，期末值与当前持仓一致
      let p = pts[0].price; for (const x of pts) { if (x.timestamp > ts) break; p = x.price; } return p * k;
    };
  } catch (e) { console.warn(`[price history] ${cid}:${addr}: ${e.message}`); return () => now; }
}

// ── 借贷市场：配置（1 小时）+ 状态（60 秒），拼成 GraphQL 的 Market 格式 ──
const MM_VIRTUAL_SHARES = 1000000n;
function mmToAssets(shares, totalAssets, totalShares, roundUp) {
  const num = BigInt(shares || '0') * (BigInt(totalAssets) + 1n), den = BigInt(totalShares) + MM_VIRTUAL_SHARES;
  return roundUp ? (num + den - 1n) / den : num / den;
}
// 一次取多个市场的配置（列表接口每次最多 100 个），放进缓存，后面逐个市场只需再取状态
async function mmPrefetchMarkets(cid, ids) {
  const todo = [...new Set(ids.map(x => x.toLowerCase()))].filter(x => !_mmCache.has(`mk:${cid}:${x}`));
  for (let i = 0; i < todo.length; i += 100) {
    const chunk = todo.slice(i, i + 100);
    const p = mmRest(`/v0/blue/markets?chain_id=${cid}&market_id=${chunk.join(',')}&limit=100`).then(r => r.data || []);
    for (const x of chunk) {
      _mmCache.set(`mk:${cid}:${x}`, { at: Date.now(), p: p.then(rows => {
        const row = rows.find(m => m.market_id.toLowerCase() === x);
        if (!row) throw new Error(`market ${x} not in batch`);
        return row;
      }) });
    }
  }
}
async function mmMarket(cid, marketId, { apy = false, collPrice = false } = {}) {
  const id = `${cid}:${marketId.toLowerCase()}`;
  const [cfg, st] = await Promise.all([
    mmMemo(`mk:${id}`, MM_HOUR, async () => (await mmRest(`/v0/blue/markets/${id}`)).data).catch(() => {
      _mmCache.delete(`mk:${id}`);   // 批量里没找到时，单独再取一次
      return mmMemo(`mk:${id}`, MM_HOUR, async () => (await mmRest(`/v0/blue/markets/${id}`)).data);
    }),
    mmMemo(`mkst:${id}`, MM_MIN, async () => (await mmRest(`/v0/blue/markets/${id}/state`)).data),
  ]);
  const [loan, coll, chain, apys] = await Promise.all([
    mmAsset(cid, cfg.loan_token),
    // 金库分配里的市场只用到抵押品的名称（风险分），不取价格；用户自己的借贷仓位才需要抵押品价格
    collPrice ? mmAsset(cid, cfg.collateral_token)
      : (cfg.collateral_token ? mmToken(cid, cfg.collateral_token).then(t => ({ address: cfg.collateral_token, symbol: t?.symbol || '?', name: t?.name || '', decimals: t?.decimals ?? 18, price: { usd: null } })) : null),
    mmChain(cid),
    apy ? mmMemo(`mkapy:${id}`, 5 * MM_MIN, async () => (await mmRest(`/v0/blue/markets/${id}/apy-averages`)).data) : null,
  ]);
  const tsa = BigInt(st.total_supply_assets), tba = BigInt(st.total_borrow_assets);
  const n = raw => mmUnits(raw, loan.decimals);
  return {
    marketId: cfg.market_id, lltv: cfg.lltv_wad, oracleAddress: cfg.oracle_address,
    loanAsset: loan, collateralAsset: coll || { symbol: null, decimals: 18, price: { usd: null } }, chain,
    state: {
      utilization: tsa > 0n ? Number(tba * 1_000_000n / tsa) / 1_000_000 : 0,
      supplyApy: apys?.supply_apy_averages?.['6h'] ?? null,
      borrowApy: apys?.borrow_apy_averages?.['6h'] ?? null,
      supplyAssetsUsd: mmUsd(n(st.total_supply_assets), loan.price.usd),
      borrowAssetsUsd: mmUsd(n(st.total_borrow_assets), loan.price.usd),
      // 可借出的余量 = 总供应 − 总借款（市场合约里的可用流动性）
      liquidityAssetsUsd: mmUsd(n((tsa > tba ? tsa - tba : 0n).toString()), loan.price.usd),
    },
    warnings: [],
    _totals: st,
  };
}

// ── 金库通用：先拿到币种地址（已上架金库从上架名单里直接拿，省一层等待），再一次并行取完其余数据 ──
const mmListedRows = (kind, cid) => mmPages(`/v0/${kind}?chain_ids=${cid}&limit=1000`, 10 * MM_MIN);
const mmVaultDetail = (kind, cid, addr) => mmMemo(`${kind === 'vaults-v1' ? 'v1' : 'v2'}:${cid}:${addr}`, MM_HOUR,
  async () => (await mmRest(`/v0/${kind}/${cid}:${addr}`)).data);
async function mmAssetAddr(kind, cid, addr) {
  const row = (await mmListedRows(kind, cid)).find(r => r.vault_address.toLowerCase() === addr.toLowerCase());
  return row?.asset_address || (await mmVaultDetail(kind, cid, addr)).asset.address;
}
async function mmPerfRaw(kind, cid, addr, wallet) {
  try {
    return await mmMemo(`perf:${kind}:${cid}:${addr}:${wallet}`, 5 * MM_MIN, async () =>
      (await mmRest(`/v0/${kind}/${cid}:${addr}/users/${wallet}/position/performance`)).data);
  } catch { return null; }
}
const mmPerf = (d, asset) => ({ pnlUsd: mmUsd(mmUnits(d?.net_earnings_assets || '0', asset.decimals), asset.price.usd) ?? 0, roe: d?.return_on_capital ?? 0 });
// 持仓不到 $1 的零碎仓位按「已取出」处理（页面本来就会过滤掉），省掉治理、分配等十来个请求
const mmIsActive = (p, asset) => BigInt(p.shares || '0') > 0n && (mmUsd(mmUnits(p.assets, asset.decimals), asset.price.usd) ?? 1) >= 1;

// ── V1 金库 ──────────────────────────────────────────────────────
async function mmV1Vault(cid, addr, asset, { light = false } = {}) {
  const id = `${cid}:${addr}`;
  const [vault, apy, chain, rewards, state, allocs, listed] = await Promise.all([
    mmVaultDetail('vaults-v1', cid, addr),
    mmMemo(`v1apy:${id}`, 5 * MM_MIN, async () => (await mmRest(`/v0/vaults-v1/${id}/apy-averages?lookback=six_hours`)).data?.apy ?? null),
    mmChain(cid),
    light ? [] : mmRewards(cid, addr),
    mmMemo(`v1st:${id}`, MM_MIN, async () => (await mmRest(`/v0/vaults-v1/${id}/state`)).data),   // 已取出的也要：历史列表显示总规模
    light ? [] : mmMemo(`v1al:${id}`, MM_MIN, async () => (await mmRest(`/v0/vaults-v1/${id}/allocations`)).data?.allocations || []),
    mmListed('vaults-v1', cid),
  ]);
  const n = raw => mmUnits(raw || '0', asset.decimals), px = asset.price.usd;
  const total = n(state.total_assets), withdrawable = mmNum(state.withdrawable_assets, asset.decimals);
  const reward = mmRewardSum(rewards) > 10 ? [] : rewards || [];   // 超过 10 倍（1000%）的奖励是异常数据，不计。与 Worker 的 apyPct 同口径
  const out = {
    address: vault.address, name: vault.name, symbol: vault.symbol, chain, asset,
    withdrawableUsd: mmUsd(withdrawable, px),   // 当下可提总额；null = 没取到
    rewardUnknown: rewards == null,
    state: { netApy: apy == null ? null : apy + mmRewardSum(reward), netApyExcludingRewards: apy, totalAssetsUsd: mmUsd(total, px),
      fee: mmWad(vault.fee_wad), curator: vault.curator, allRewards: reward, allocation: [] },
    warnings: [], metadata: { description: null },
  };
  if (light) return out;
  const active = allocs.filter(a => BigInt(a.supply_assets || '0') > 0n);
  await mmPrefetchMarkets(cid, active.map(a => a.market_id));
  const markets = await Promise.all(active.map(a => mmMarket(cid, a.market_id)));
  out.state.allocation = active.map((a, i) => ({
    market: markets[i], supplyAssetsUsd: mmUsd(n(a.supply_assets), px),
    supplyCap: a.supply_cap, supplyCapUsd: mmUsd(n(a.supply_cap), px), supplyQueueIndex: a.supply_queue_index,
  }));
  if (!listed.has(vault.address.toLowerCase())) out.warnings.push({ type: 'not_whitelisted', level: 'YELLOW' });
  if (vault.timelock_seconds != null && Number(vault.timelock_seconds) < 3 * 86400) out.warnings.push({ type: 'short_timelock', level: 'RED' });
  if (total > 0 && withdrawable != null && withdrawable < total * 0.005) out.warnings.push({ type: 'low_liquidity', level: 'YELLOW' });
  return out;
}

async function mmV1Positions(wallet) {
  mmListedRows('vaults-v1', 1).catch(() => {});   // 与持仓列表同时开始取
  const rows = await mmPages(`/v0/vaults-v1/users/${wallet}/positions?active_only=false&limit=100`);
  return Promise.all(rows.map(async p => {
    const asset = await mmAsset(p.chain_id, await mmAssetAddr('vaults-v1', p.chain_id, p.vault_address));
    const [vault, perf] = await Promise.all([
      mmV1Vault(p.chain_id, p.vault_address, asset, { light: !mmIsActive(p, asset) }),
      mmPerfRaw('vaults-v1', p.chain_id, p.vault_address, wallet),
    ]);
    return { state: { assets: p.assets, shares: p.shares, assetsUsd: mmUsd(mmUnits(p.assets, asset.decimals), asset.price.usd) ?? 0, ...mmPerf(perf, asset) }, vault };
  }));
}

// ── V2 金库 ──────────────────────────────────────────────────────
async function mmV2Vault(cid, addr, asset, { light = false } = {}) {
  const id = `${cid}:${addr}`;
  const full = (fn) => (light ? null : fn());
  const detailP = mmVaultDetail('vaults-v2', cid, addr);
  const [vault, nativeApy, chain, rewards, curators, state, wopt, sentinels, allocators, pending, listed] = await Promise.all([
    detailP,
    // 已全部取出的 V2 金库在历史列表里不显示 APY，省掉这个请求
    full(() => mmMemo(`v2apy:${id}`, 5 * MM_MIN, async () => (await mmRest(`/v1/vaults-v2/${id}/apy-averages?lookback=six_hours`)).data?.apy ?? null)),
    mmChain(cid),
    light ? [] : mmRewards(cid, addr),
    // 管理人列表还带图片，用作金库标志（GraphQL 的 metadata.image 也是按管理人给的）；管理人对不上时再用 owner 找
    detailP.then(async v => {
      const items = await mmCuratorItems(v.curator);
      return items.length ? items : (await mmCuratorItems(v.owner)).map(c => ({ ...c, ownerOnly: true }));
    }),
    full(() => mmMemo(`v2st:${id}`, MM_MIN, async () => (await mmRest(`/v1/vaults-v2/${id}/state`)).data)),
    full(() => mmMemo(`v2wo:${id}`, MM_MIN, async () => (await mmRest(`/v0/vaults-v2/${id}/withdrawal-options`)).data)),
    full(() => mmMemo(`v2se:${id}`, 10 * MM_MIN, async () => (await mmRest(`/v0/vaults-v2/${id}/sentinels`)).data || [])),
    full(() => mmMemo(`v2ao:${id}`, 10 * MM_MIN, async () => (await mmRest(`/v0/vaults-v2/${id}/allocators`)).data || [])),
    full(() => mmPages(`/v0/vaults-v2/${id}/pending-governance-actions?limit=100`, 5 * MM_MIN)),
    full(() => mmListed('vaults-v2', cid)),
  ]);
  const apy = nativeApy == null ? null : nativeApy + mmRewardSum(rewards);
  const out = {
    address: vault.address, name: vault.name, symbol: vault.symbol, chain, asset,
    netApy: apy, avgNetApy: apy, netApyExcludingRewards: nativeApy,
    totalAssetsUsd: null, liquidityUsd: 0, idleAssetsUsd: 0, forceDeallocatableLiquidityUsd: 0, sharePrice: null,
    performanceFee: mmWad(vault.performance_fee_wad),
    // Read API 给的是每秒费率，换算成年化小数，与 GraphQL 一致
    managementFee: mmWad(vault.management_fee_wad) * 31_536_000,
    maxRate: vault.max_rate_per_second_wad ?? null,
    warnings: [], metadata: { description: null, image: curators.find(c => c.image)?.image || null },
    owner: vault.owner ? { address: vault.owner } : null,
    curator: vault.curator ? { address: vault.curator } : null,
    curators: { items: curators.filter(c => !c.ownerOnly) },
    allocators: [], sentinels: [],
    timelocks: (vault.governance?.timelocks || []).map(t => ({
      functionName: t.function_name, duration: Number(t.timelock_seconds),
      abdicatedAt: t.is_abdicated ? (t.abdicated_at_timestamp ?? 1) : null,
    })),
    rewardUnknown: rewards == null, listed: null, withdrawTiers: null,
    pendingConfigs: { items: [] },
  };
  if (light) return out;
  const n = raw => mmUnits(raw || '0', asset.decimals), px = asset.price.usd;
  const idle = n(state.idle_assets);
  // 可提流动性的每一项：接口没给就是 null（不知道），不当成 0。与 Worker 同口径
  const q = raw => mmNum(raw, asset.decimals);
  const direct = q(state.withdrawable_assets);
  const force = wopt?.adapter_penalties ? wopt.adapter_penalties.reduce((s, a) => { const x = q(a.force_deallocatable_assets); return s == null || x == null ? null : s + x; }, 0) : null;
  const total = n(state.total_assets);
  Object.assign(out, {
    totalAssetsUsd: mmUsd(total, px),
    liquidityUsd: mmUsd(direct == null ? null : Math.max(0, direct - idle), px),
    idleAssetsUsd: mmUsd(idle, px) ?? 0,
    forceDeallocatableLiquidityUsd: mmUsd(force, px),
    // 提款按罚金从低到高取用：直接可提（含闲置）→ 各通道强制取回（收该通道罚金率）。与 Worker 的 withdrawTiers 同口径
    // 流动性明细弹窗、卡片上的 ⓘ 和罚金超限提示都读它
    withdrawTiers: wopt?.adapter_penalties ? [
      { kind: 'direct', adapter: null, usd: mmUsd(direct, px), rate: 0 },
      ...wopt.adapter_penalties.map(a => ({
        kind: a.adapter_kind || 'adapter', adapter: (a.adapter_address || '').toLowerCase(),
        usd: mmUsd(q(a.force_deallocatable_assets), px), rate: mmNum(a.penalty_rate_wad, 18),
      })),
    ].sort((a, b) => (a.rate ?? 1) - (b.rate ?? 1)) : null,   // 费率不知道的排最后；null = 罚金信息没取到
    sharePrice: state.share_price_ray ? mmUnits(state.share_price_ray, 27) : null,
    allocators: allocators.map(a => ({ allocator: { address: a.role_address } })),
    sentinels: sentinels.map(s => ({ sentinel: { address: s.role_address } })),
    listed: listed.has(vault.address.toLowerCase()),   // Read API 没有上架日期，只知道现在在不在名单里
    // 接口认不出类型的提案（unknown 或没给）：没过期的照样显示为「未知操作」，过期的不留。与 Worker 的 fetchGov 同口径
    pendingConfigs: { items: pending.filter(a => (a.action_type && a.action_type !== 'unknown') || !(a.executable_at_timestamp < Date.now() / 1000 - 86400))
      .map(a => ({ validAt: a.executable_at_timestamp, functionName: mmPascal(a.action_type || 'unknown'), txHash: a.submitted_transaction_hash,
        // 罚金率调整提案带上通道和新费率，页面写「0% → 0.50%」
        ...(a.action_type === 'set_force_deallocate_penalty' && a.parameters ? { adapter: (a.parameters.adapter || '').toLowerCase(), newRate: mmNum(a.parameters.new_penalty_wad, 18) } : {}) })) },
  });
  if (!listed.has(vault.address.toLowerCase())) out.warnings.push({ type: 'not_whitelisted', level: 'YELLOW' });
  if (total > 0 && direct != null && force != null && direct + force < total * 0.005) out.warnings.push({ type: 'low_liquidity', level: 'YELLOW' });
  return out;
}

const mmV2Rows = wallet => mmPages(`/v0/vaults-v2/users/${wallet}/positions?active_only=false&limit=100`);
async function mmV2Positions(wallet, chainId) {
  mmListedRows('vaults-v2', chainId).catch(() => {});   // 与持仓列表同时开始取
  const rows = (await mmV2Rows(wallet)).filter(p => p.chain_id === chainId);
  return Promise.all(rows.map(async p => {
    const asset = await mmAsset(p.chain_id, await mmAssetAddr('vaults-v2', p.chain_id, p.vault_address));
    const active = mmIsActive(p, asset);
    // 页面取完持仓才会去取每个金库的市场分配；这里提前开始，两段时间重叠
    if (active) mmV2Allocations(p.chain_id, p.vault_address).catch(() => {});
    const [vault, perf] = await Promise.all([
      mmMemo(`v2pos:${p.chain_id}:${p.vault_address}:${active}`, MM_MIN, () => mmV2Vault(p.chain_id, p.vault_address, asset, { light: !active })),
      mmPerfRaw('vaults-v2', p.chain_id, p.vault_address, wallet),
    ]);
    return { shares: p.shares, assets: p.assets, assetsUsd: mmUsd(mmUnits(p.assets, asset.decimals), asset.price.usd) ?? 0, ...mmPerf(perf, asset), vault };
  }));
}

// V2 金库的市场分配：按适配器分组，拼成 GraphQL 的 MorphoMarketV1Adapter 格式
const mmV2Allocations = (cid, addr) => mmMemo(`v2alloc:${cid}:${addr.toLowerCase()}`, MM_MIN, () => _mmV2Allocations(cid, addr));
async function _mmV2Allocations(cid, addr) {
  const id = `${cid}:${addr}`;
  const [d, vault] = await Promise.all([
    mmMemo(`v2al:${id}`, MM_MIN, async () => (await mmRest(`/v0/vaults-v2/${id}/allocations`)).data),
    mmMemo(`v2:${id}`, MM_HOUR, async () => (await mmRest(`/v0/vaults-v2/${id}`)).data),
  ]);
  const asset = await mmAsset(cid, vault.asset.address);
  await mmPrefetchMarkets(cid, (d?.allocations || []).flatMap(a => (a.caps || []).filter(c => c.market_id && BigInt(c.allocated_assets || '0') > 0n).map(c => c.market_id)));
  const items = [];
  for (const a of d?.allocations || []) {
    const caps = (a.caps || []).filter(c => c.market_id && BigInt(c.allocated_assets || '0') > 0n);
    if (!caps.length) continue;
    const markets = await Promise.all(caps.map(c => mmMarket(cid, c.market_id)));
    const usdOf = c => mmUsd(mmUnits(c.expected_supply_assets || c.allocated_assets, asset.decimals), asset.price.usd) || 0;   // 含未结利息的当前供应量
    items.push({
      type: 'MorphoMarketV1', assetsUsd: caps.reduce((s, c) => s + usdOf(c), 0),
      positions: { items: caps.map((c, i) => ({ state: { supplyAssetsUsd: usdOf(c) }, market: markets[i] })) },
    });
  }
  return { vaultV2ByAddress: { adapters: { items } } };
}

// ── 借贷市场仓位 ─────────────────────────────────────────────────
function mmHealthFactor(collateral, oraclePrice, lltvWad, borrowAssets) {
  if (borrowAssets === 0n || oraclePrice == null) return null;
  const maxBorrow = BigInt(collateral || '0') * BigInt(oraclePrice) / (10n ** 36n) * BigInt(lltvWad) / (10n ** 18n);
  return Number(maxBorrow * 1_000_000n / borrowAssets) / 1_000_000;
}
async function mmMarketPositions(wallet) {
  const rows = await mmPages(`/v0/blue/users/${wallet}/positions?limit=100`);
  return Promise.all(rows.map(async p => {
    const m = await mmMarket(p.chain_id, p.market_id, { apy: true, collPrice: true });
    const t = m._totals;
    const supply = mmToAssets(p.supply_shares, t.total_supply_assets, t.total_supply_shares, false);
    const borrow = mmToAssets(p.borrow_shares, t.total_borrow_assets, t.total_borrow_shares, true);
    let hf = null;
    if (borrow > 0n && m.oracleAddress) {
      const op = await mmMemo(`orc:${p.chain_id}:${m.oracleAddress}`, MM_MIN, async () => (await mmRest(`/v0/oracles/${p.chain_id}:${m.oracleAddress}/state`)).data?.price ?? null);
      hf = mmHealthFactor(p.collateral_assets, op, m.lltv, borrow);
    }
    const ld = m.loanAsset.decimals, cd = m.collateralAsset.decimals;
    return {
      healthFactor: hf,
      state: {
        supplyShares: p.supply_shares || '0', supplyAssets: supply.toString(), supplyAssetsUsd: mmUsd(mmUnits(supply, ld), m.loanAsset.price.usd) ?? 0,
        borrowShares: p.borrow_shares || '0', borrowAssets: borrow.toString(), borrowAssetsUsd: mmUsd(mmUnits(borrow, ld), m.loanAsset.price.usd) ?? 0,
        collateral: p.collateral_assets || '0', collateralUsd: mmUsd(mmUnits(p.collateral_assets || '0', cd), m.collateralAsset.price.usd) ?? 0,
      },
      market: m,
    };
  }));
}

// ── 收益率曲线：Read API 只能选固定范围，取覆盖 startTs 的最小范围再截掉多余的 ──
function mmLookbackFor(startTs) {
  const days = (Date.now() / 1000 - startTs) / 86400;
  if (days <= 7) return 'seven_days';
  if (days <= 30) return 'thirty_days';
  if (days <= 90) return 'ninety_days';
  if (days <= 365) return 'one_year';
  return 'inception';
}
async function mmApyHistory(kind, cid, addr, startTs) {
  const rows = await mmMemo(`apyh:${kind}:${cid}:${addr}:${mmLookbackFor(startTs)}`, 10 * MM_MIN, async () =>
    (await mmRest(`/v0/${kind}/${cid}:${addr}/apy/history?lookback=${mmLookbackFor(startTs)}`)).data || []);
  const rewards = await mmRewardByDay(cid, addr);
  return rows.filter(r => r.timestamp >= startTs && r.apy != null)
    .map(r => ({ x: r.timestamp, y: r.apy + (rewards.get(Math.floor(r.timestamp / 86400) * 86400) || 0) }));
}

// ── 持仓历史（期间 P&L 用）：逐个金库取历史，按时间桶对齐后合计 ──
// 美元值 = 当时数量 × 当天价格（DefiLlama）；取不到历史价格时退回现价并记日志
function mmBucket(ts, interval) {
  const step = { HOUR: 3600, DAY: 86400, WEEK: 604800, MONTH: 2592000 }[interval] || 86400;
  return Math.floor(ts / step) * step;
}
function mmSumSeries(seriesList, interval) {
  const buckets = new Set(), maps = seriesList.map(s => {
    const m = new Map();
    for (const pt of s) { const b = mmBucket(pt.ts, interval); buckets.add(b); m.set(b, pt.usd); }
    return m;
  });
  const sorted = [...buckets].sort((a, b) => a - b);
  // 每个金库在自己没有数据点的桶里沿用上一个值（只在它出现之后）
  return sorted.map(b => ({ x: b, y: maps.reduce((sum, m) => {
    let last = null; for (const [k, v] of m) if (k <= b) last = v; return sum + (last || 0);
  }, 0) }));
}
async function mmUserHistory(wallet, chainId, startTs, endTs, interval) {
  const lookback = mmLookbackFor(startTs);
  const v1 = (await mmPages(`/v0/vaults-v1/users/${wallet}/positions?active_only=false&limit=100`)).filter(p => p.chain_id === chainId);
  const v2 = (await mmV2Rows(wallet)).filter(p => p.chain_id === chainId);
  const mk = (await mmPages(`/v0/blue/users/${wallet}/positions?limit=100`)).filter(p => p.chain_id === chainId);
  const vaultSeries = async (kind, p) => {
    const v = await mmVaultDetail(kind, p.chain_id, p.vault_address);
    const [asset, pxAt] = await Promise.all([mmAsset(p.chain_id, v.asset.address), mmPriceAt(p.chain_id, v.asset.address, startTs)]);
    const rows = (await mmRest(`/v0/${kind}/${p.chain_id}:${p.vault_address}/users/${wallet}/position/history?lookback=${lookback}`)).data || [];
    return rows.map(r => ({ ts: r.timestamp, usd: mmUnits(r.assets, asset.decimals) * (pxAt(r.timestamp) ?? 0) }));
  };
  const marketSeries = async p => {
    const m = await mmMarket(p.chain_id, p.market_id);
    const [rows, pxAt] = await Promise.all([
      mmRest(`/v0/blue/markets/${p.chain_id}:${p.market_id}/users/${wallet}/position/history?lookback=${lookback}`).then(r => r.data || []),
      mmPriceAt(p.chain_id, m.loanAsset.address, startTs),
    ]);
    const t = m._totals;   // shortcut: 份额按现在的份额价格折算（借贷市场份额价格变化很慢），以后有历史总量接口再换
    return rows.map(r => ({ ts: r.timestamp, usd: mmUnits(mmToAssets(r.supply_shares, t.total_supply_assets, t.total_supply_shares, false), m.loanAsset.decimals) * (pxAt(r.timestamp) ?? 0) }));
  };
  const [s1, s2, s3] = await Promise.all([
    Promise.all(v1.map(p => vaultSeries('vaults-v1', p))),
    Promise.all(v2.map(p => vaultSeries('vaults-v2', p))),
    Promise.all(mk.map(marketSeries)),
  ]);
  const win = s => mmSumSeries(s, interval).filter(p => p.x >= mmBucket(startTs, interval) && p.x <= endTs);
  return { userByAddress: { historicalState: {
    vaultsAssetsUsd: win(s1), vaultV2sAssetsUsd: win(s2), marketsSupplyAssetsUsd: win(s3),
  } } };
}

// ── 某些时刻各金库的份额价格（资产数量 / 原始份额），给时间段收益算期初、期末持有数量用 ──
// 持仓历史一天一个点（一年回看时一周一个点），取目标时刻前后两点线性插值。
// 返回 [{ 金库地址小写: 份额价格 }, ...]，与 tsList 一一对应；查不到的金库不出现。
async function mmSharePricesAt(wallet, tsList) {
  const lookback = mmLookbackFor(Math.min(...tsList));
  const rows = [
    ...(await mmPages(`/v0/vaults-v1/users/${wallet}/positions?active_only=false&limit=100`)).map(p => ['vaults-v1', p]),
    ...(await mmV2Rows(wallet)).map(p => ['vaults-v2', p]),
  ];
  const out = tsList.map(() => ({}));
  await Promise.all(rows.map(async ([kind, p]) => {
    try {
      const v = await mmVaultDetail(kind, p.chain_id, p.vault_address);
      const dec = (await mmAsset(p.chain_id, v.asset.address)).decimals;
      const hist = ((await mmRest(`/v0/${kind}/${p.chain_id}:${p.vault_address}/users/${wallet}/position/history?lookback=${lookback}`)).data || [])
        // 份额只剩零头时资产会记成 0，这种点算不出份额价格，去掉
        .filter(r => Number(r.shares) > 0 && Number(r.assets) > 0)
        .map(r => ({ ts: r.timestamp, pps: mmUnits(r.assets, dec) / Number(r.shares) }))
        .sort((a, b) => a.ts - b.ts);
      if (!hist.length) return;
      tsList.forEach((ts, i) => {
        const after = hist.findIndex(h => h.ts >= ts);
        let pps;
        if (after === -1) pps = hist[hist.length - 1].pps;
        else if (after === 0) pps = hist[0].pps;
        else { const a = hist[after - 1], b = hist[after]; pps = a.pps + (b.pps - a.pps) * (ts - a.ts) / (b.ts - a.ts); }
        out[i][p.vault_address.toLowerCase()] = pps;
      });
    } catch (e) { console.warn(`[pps] ${p.vault_address}: ${e.message}`); }
  }));
  return out;
}

// ── 交易流水：逐个金库取（包括已全部取出的金库），一次返回全部，翻页请求返回空 ──
async function mmActivity(kind, cid, vaultAddr, wallet) {
  const out = []; let cursor = null;
  for (let i = 0; i < 20; i++) {
    const r = await mmRest(`/v0/${kind}/${cid}:${vaultAddr}/users/${wallet}/position/activity?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...(r.data || [])); cursor = r.cursor || null;
    if (!cursor) break;
  }
  return out.filter(e => e.type === 'deposit' || e.type === 'withdraw');
}
async function mmTxVault(kind, cid, addr) {
  const v = await mmVaultDetail(kind, cid, addr);
  const [asset, chain] = await Promise.all([mmAsset(cid, v.asset.address), mmChain(cid)]);
  return { address: v.address, name: v.name, symbol: v.symbol, asset, chain };
}
async function mmTransactions(kind, wallet) {
  const rows = kind === 'vaults-v1'
    ? await mmPages(`/v0/vaults-v1/users/${wallet}/positions?active_only=false&limit=100`)
    : await mmV2Rows(wallet);
  const perVault = await Promise.all(rows.map(async p => {
    const [vault, events] = await Promise.all([mmTxVault(kind, p.chain_id, p.vault_address), mmActivity(kind, p.chain_id, p.vault_address, wallet)]);
    return events.map(e => ({
      txHash: e.tx_hash, timestamp: e.timestamp, logIndex: e.log_index,
      type: e.type === 'deposit' ? 'Deposit' : 'Withdraw',
      assets: e.data?.assets, shares: e.data?.shares, vault,
      data: { assets: e.data?.assets, onBehalf: e.data?.on_behalf || null },
    }));
  }));
  return perVault.flat().sort((a, b) => b.timestamp - a.timestamp);
}

// ── 按查询名分发 ─────────────────────────────────────────────────
async function readGql(query, v = {}) {
  const op = (String(query).match(/query\s+(\w+)/) || [])[1];
  switch (op) {
    case 'GetUserVaultPositions':   return { vaultPositions: { items: await mmV1Positions(v.address) } };
    case 'GetUserMarketPositions':  return { marketPositions: { items: await mmMarketPositions(v.address) } };
    case 'GetUserVaultV2Positions': return { userByAddress: { vaultV2Positions: await mmV2Positions(v.address, v.chainId) } };
    case 'GetV2VaultAllocations':   return mmV2Allocations(v.chainId, v.address);
    case 'GetVaults':               return { vaults: { items: [] } };   // 推荐页已在 Sprint 3.1 删除，数据没人用
    case 'GetCurators':             return { curators: { items: (await mmCurators()).map(c => ({
                                      name: c.name, verified: !!c.verified, addresses: (c.addresses || []).map(a => ({ address: a.curator_address })) })) } };
    case 'GetV1ApyHistory':         return { vaultByAddress: { historicalState: { netApy: await mmApyHistory('vaults-v1', v.chainId, v.address, v.startTs) } } };
    case 'GetV2ApyHistory':         return { vaultV2ByAddress: { historicalState: { avgNetApy: await mmApyHistory('vaults-v2', v.chainId, v.address, v.startTs) } } };
    case 'GetUserPortfolioHistory': return mmUserHistory(v.address, v.chainId, v.startTs, v.endTs, v.interval);
    case 'GetV1Transactions':       return { vaultV1Transactions: { pageInfo: {}, items: v.cursor ? [] : await mmTransactions('vaults-v1', v.address) } };
    case 'GetV2Transactions': {
      const all = v.skip ? [] : await mmTransactions('vaults-v2', v.address);
      return { vaultV2transactions: { pageInfo: { countTotal: all.length, count: all.length }, items: all } };
    }
    default: throw new Error(`Read API 模式不支持这个查询：${op || '（无查询名）'}`);
  }
}
// ═══ READ-EMULATOR END ═════════════════════════════════════════════
