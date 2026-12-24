/**
 * CardWise TW — Dual-Mode API Adapter & Standalone Offline Engine (v2.1 Multi-Variant Support)
 * - Supports owning multiple network/tier variants of the same card (e.g. uniopen 世界卡 + 鈦金卡, LINE Pay VISA + JCB + Mastercard).
 * - Automatically detects FastAPI backend (/api/health) or runs 100% offline inside the Android APK.
 */

const STORAGE_KEY = "cardwise_tw_offline_state_v2";

const DOMAIN_LABELS = {
  "www.ctbcbank.com": "中國信託官網",
  "mkt.ctbcbank.com": "中國信託活動專頁",
  "bank.sinopac.com": "永豐銀行官網",
  "mma.sinopac.com": "永豐銀行登錄專區",
  "www.esunbank.com": "玉山銀行官網",
  "event.esunbank.com.tw": "玉山銀行活動專頁",
  "www.taishinbank.com.tw": "台新銀行官網",
  "richart.tw": "台新 Richart 官網",
  "mkt.jkopay.com": "街口聯名卡活動專頁",
  "www.fubon.com": "台北富邦銀行官網",
  "cardpromote.taipeifubon.com.tw": "富邦信用卡優惠專區",
  "www.cathay-cube.com.tw": "國泰世華銀行官網",
  "www.cathaybk.com.tw": "國泰世華銀行官網",
  "www.dbs.com.tw": "星展銀行官網",
  "www.pchomeprime.com.tw": "星展 PChome 聯名卡專頁",
  "www.hncb.com.tw": "華南銀行官網",
  "card.ubot.com.tw": "聯邦銀行官網",
  "activity.ubot.com.tw": "聯邦銀行活動專頁",
  "card.firstbank.com.tw": "第一銀行官網",
  "www.megabank.com.tw": "兆豐銀行官網",
  "www.hsbc.com.tw": "滙豐銀行官網",
  "shop.hsbc.com.tw": "滙豐刷卡優惠專區",
  "www.sc.com": "渣打銀行官網",
  "service.standardchartered.com.tw": "渣打銀行活動登錄頁",
  "www.kgibank.com.tw": "凱基銀行官網",
  "www.feib.com.tw": "遠東商銀官網",
  "www.tcb-bank.com.tw": "合作金庫官網",
  "www.bankchb.com": "彰化銀行官網",
  "www.landbank.com.tw": "臺灣土地銀行官網",
  "ecard.bot.com.tw": "臺灣銀行信用卡官網",
  "www.tbb.com.tw": "臺灣企銀官網",
  "ebank.tbb.com.tw": "臺灣企銀登錄專區",
  "www.skbank.com.tw": "新光銀行官網",
  "www.yuantabank.com.tw": "元大銀行官網",
  "www.scsb.com.tw": "上海商銀官網",
  "www.card.rakuten.com.tw": "台灣樂天信用卡官網",
  "www.americanexpress.com": "美國運通官網",
  "www.tcbbank.com.tw": "台中銀行官網",
  "www.sunnybank.com.tw": "陽信銀行官網",
  "www.entiebank.com.tw": "安泰銀行官網",
  "www.bok.com.tw": "高雄銀行官網",
  "www.hwataibank.com.tw": "華泰銀行官網",
  "www.cotabank.com.tw": "三信商銀官網",
  "www.aeoncard.com.tw": "永旺信用卡官網",
  "www.o-bank.com": "王道銀行官網",
  "www.cardu.com.tw": "卡優新聞網（信用卡資料庫）",
  "icard.ai": "iCard.AI（2026 信用卡資料庫）",
  "cardli.app": "Cardli（2026 華南卡庫）",
};

const SOURCE_TYPE_LABELS = {
  official_seed: "官方公告收錄",
  live_scrape: "官網即時抓取",
  ai_parsed: "AI 條文解析",
  text_parser: "條文規則解析",
  manual: "手動新增",
};

const PM_LABELS = {
  physical_card: "實體刷卡",
  apple_google_pay: "Apple/Google Pay",
  line_pay: "LINE Pay",
  icash_pay: "icash Pay",
  jko_pay: "街口支付",
  taishin_pay: "台新 Pay",
  pi_wallet: "Pi 拍錢包",
  cpc_pay: "中油 Pay",
  hami_pay: "Hami Pay",
  other_wallet: "指定行動支付",
};

let runtimeMode = null; // "server" | "offline_apk"
let store = null;

export function makeWalletId(cardId, network, tier) {
  const safeNet = String(network || "VISA").trim().replaceAll("/", "-").replaceAll("::", "-");
  const safeTier = String(tier || "一般卡").trim().replaceAll("/", "-").replaceAll("::", "-");
  return `${cardId}::${safeNet}::${safeTier}`;
}

function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function nowIso() {
  return new Date().toISOString().slice(0, 19);
}

function parseDateMs(str) {
  const [y, m, d] = String(str || "2026-12-31").split("-").map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

function evaluatePromoStatus(validFrom, validTo, refDateStr) {
  const refMs = parseDateMs(refDateStr || todayIso());
  const startMs = parseDateMs(validFrom);
  const endMs = parseDateMs(validTo);
  const daysLeft = Math.round((endMs - refMs) / 86400000);
  if (refMs < startMs) return { status: "upcoming", days_left: daysLeft };
  if (refMs > endMs) return { status: "expired", days_left: daysLeft };
  if (daysLeft <= 14) return { status: "expiring_soon", days_left: daysLeft };
  return { status: "active", days_left: daysLeft };
}

function buildSourceInfo(sourceUrl, sourceType = "official_seed", lastSyncedAt = "") {
  const url = String(sourceUrl || "").trim();
  let domain = "";
  try {
    if (url) domain = new URL(url).hostname.toLowerCase();
  } catch {
    domain = "";
  }
  const name = DOMAIN_LABELS[domain] || domain || "自訂／未附網址";
  const typeLabel = SOURCE_TYPE_LABELS[sourceType] || "官方公告收錄";
  const verifiedDate = (lastSyncedAt || "").slice(0, 10) || todayIso();
  return {
    source_url: url,
    source_domain: domain,
    source_name: name,
    source_type: sourceType || "official_seed",
    source_type_label: typeLabel,
    verified_date: verifiedDate,
  };
}

function saveStore() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors
  }
}

function migrateLegacyOfflineWallet(s) {
  let changed = false;
  const newWallet = {};
  const cardToFirstWid = {};
  for (const [k, w] of Object.entries(s.wallet || {})) {
    const wid = w.wallet_id || makeWalletId(w.card_id || k, w.selected_network, w.selected_tier);
    if (!w.wallet_id || k !== wid) changed = true;
    newWallet[wid] = { ...w, wallet_id: wid, card_id: w.card_id || k };
    if (!cardToFirstWid[newWallet[wid].card_id]) {
      cardToFirstWid[newWallet[wid].card_id] = wid;
    }
  }
  s.wallet = newWallet;
  for (const prof of s.profiles || []) {
    if (!Array.isArray(prof.wallet_ids)) {
      const legacy = prof.card_ids || [];
      prof.wallet_ids = legacy
        .map((id) => (newWallet[id] ? id : cardToFirstWid[id]))
        .filter(Boolean);
      changed = true;
    }
  }
  return changed;
}

async function ensureOfflineStore() {
  if (store) return store;

  let bundle = null;
  try {
    const res = await fetch("./catalog_bundle.json");
    if (res.ok) bundle = await res.json();
  } catch {
    bundle = null;
  }

  let saved = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch {
    saved = null;
  }

  const now = nowIso();
  const baseBanks = bundle?.banks || [];
  const baseCards = bundle?.cards || [];
  const baseRates = bundle?.currency_rates || [];
  const basePromos = bundle?.promos || [];
  const defaultWallet = bundle?.default_wallet || [];

  if (!saved) {
    const walletMap = {};
    for (const w of defaultWallet) {
      const wid = makeWalletId(w.card_id, w.selected_network, w.selected_tier);
      walletMap[wid] = {
        wallet_id: wid,
        card_id: w.card_id,
        selected_network: w.selected_network,
        selected_tier: w.selected_tier,
        is_active: 1,
        monthly_spent_twd: 0,
        notes: w.notes || "",
        added_at: now,
      };
    }
    const ownedWids = Object.keys(walletMap);
    store = {
      banks: baseBanks,
      cards: baseCards,
      currency_rates: baseRates,
      promos: basePromos,
      wallet: walletMap,
      profiles: [
        { id: "outing_now", name: "本次出門帶的卡", icon: "🎒", is_active: true, created_at: now, wallet_ids: ownedWids.slice(0, 5) },
        { id: "japan_trip", name: "日本／海外旅遊卡包", icon: "✈️", is_active: false, created_at: now, wallet_ids: [] },
        { id: "online_pay", name: "網購／行動支付卡包", icon: "📱", is_active: false, created_at: now, wallet_ids: [] },
      ],
      sync_logs: [
        {
          id: 1,
          card_id: null,
          card_name: null,
          status: "success",
          mode: "offline_apk_bundle",
          url_fetched: "",
          rules_extracted: basePromos.length,
          message: `已載入內建全台 ${baseBanks.length} 家銀行離線資料庫（${baseCards.length} 張卡、${basePromos.length} 條優惠）`,
          created_at: now,
        },
      ],
      last_synced_at: bundle?.generated_at || now,
    };
    saveStore();
    return store;
  }

  store = saved;
  migrateLegacyOfflineWallet(store);

  if (bundle) {
    const bankIds = new Set(store.banks.map((b) => b.id));
    for (const b of baseBanks) {
      if (!bankIds.has(b.id)) store.banks.push(b);
    }
    const baseCardMap = Object.fromEntries(baseCards.map((c) => [c.id, c]));
    const existingCardIds = new Set(store.cards.map((c) => c.id));
    store.cards = store.cards.map((c) => {
      const fresh = baseCardMap[c.id];
      return fresh ? { ...c, networks: fresh.networks, tiers: fresh.tiers } : c;
    });
    for (const c of baseCards) {
      if (!existingCardIds.has(c.id)) store.cards.push(c);
    }
    const rateCodes = new Set(store.currency_rates.map((r) => r.currency_code));
    for (const r of baseRates) {
      if (!rateCodes.has(r.currency_code)) store.currency_rates.push(r);
    }
    const promoIds = new Set(store.promos.map((p) => p.id));
    for (const p of basePromos) {
      if (!promoIds.has(p.id)) store.promos.push(p);
    }
    saveStore();
  }
  return store;
}

function getEnrichedContext() {
  const banksMap = Object.fromEntries(store.banks.map((b) => [b.id, b]));
  const ratesMap = Object.fromEntries(store.currency_rates.map((r) => [r.currency_code, r]));
  const cards = store.cards.map((c) => {
    const b = banksMap[c.bank_id] || {};
    return {
      ...c,
      bank_short_name: b.short_name || c.bank_id,
      bank_accent_color: b.accent_color || c.accent_color,
      bank_registration_url: b.registration_url || b.official_url || c.official_url,
    };
  });
  return { banksMap, ratesMap, cards };
}

function formatRateLabel(promo, cinfo) {
  const rv = Number(promo.rate_value);
  const rvStr = Number.isInteger(rv) ? String(rv) : String(Number(rv.toFixed(2)));
  if (promo.rate_type === "percent") return `${rvStr}% ${cinfo.display_name}`;
  if (promo.rate_type === "per_twd") return `每 NT$${rvStr} = 1 ${cinfo.unit_label}${cinfo.display_name}`;
  if (promo.rate_type === "fixed_discount") return `現折 ${rvStr} ${cinfo.unit_label}`;
  return rvStr;
}

function calcPromoUnits(promo, amountTwd) {
  const rt = promo.rate_type;
  const rv = Number(promo.rate_value || 0);
  const cap = promo.cap_original_units;
  let raw = 0;
  let ceiling = null;
  if (rt === "percent") {
    raw = amountTwd * (rv / 100);
    ceiling = cap != null && rv > 0 ? cap / (rv / 100) : null;
  } else if (rt === "per_twd") {
    raw = rv > 0 ? amountTwd / rv : 0;
    ceiling = cap != null && rv > 0 ? cap * rv : null;
  } else if (rt === "fixed_discount") {
    raw = rv;
  }
  let earned = raw;
  let hitCap = false;
  if (cap != null && raw > cap) {
    earned = Number(cap);
    hitCap = true;
  }
  return {
    earned_units: Math.round(earned * 100) / 100,
    hit_cap: hitCap,
    ceiling_twd: ceiling != null ? Math.round(ceiling) : null,
  };
}

function getProfilesWithCounts() {
  const validWids = new Set(Object.keys(store.wallet));
  return store.profiles.map((p) => {
    const wids = (p.wallet_ids || []).filter((wid) => validWids.has(wid));
    const cids = [...new Set(wids.map((wid) => store.wallet[wid]?.card_id).filter(Boolean))];
    return { ...p, wallet_ids: wids, card_ids: cids, card_count: wids.length };
  });
}

function localRecommend(payload) {
  const { cards, ratesMap } = getEnrichedContext();
  const channel = payload.channel || "physical";
  const region = payload.region || "domestic";
  const amountTwd = Math.max(1, Number(payload.amount_twd || 1000));
  const paymentMethod = payload.payment_method || "physical_card";
  const merchantCategory = payload.merchant_category || "general";
  const merchantQuery = String(payload.merchant_query || "").trim();
  const includeReg = payload.include_registration_promos !== false;
  const deductFee = payload.deduct_overseas_fee !== false;
  const onlyMyWallet = payload.only_my_wallet !== false;
  const scope = payload.scope || null;
  const refDateStr = payload.reference_date || todayIso();
  const isOverseas = region === "overseas" || region === "japan_korea";

  const profiles = getProfilesWithCounts();
  const activeProfile = payload.profile_id
    ? profiles.find((p) => p.id === payload.profile_id)
    : profiles.find((p) => p.is_active) || profiles[0] || null;
  const carrySet = new Set(activeProfile?.wallet_ids || []);

  const variantsByCard = {};
  for (const w of Object.values(store.wallet)) {
    if (!variantsByCard[w.card_id]) variantsByCard[w.card_id] = [];
    variantsByCard[w.card_id].push(w);
  }

  const promosByCard = {};
  for (const p of store.promos) {
    if (!promosByCard[p.card_id]) promosByCard[p.card_id] = [];
    promosByCard[p.card_id].push(p);
  }

  const results = [];
  for (const card of cards) {
    if (payload.bank_id && payload.bank_id !== "all" && card.bank_id !== payload.bank_id) continue;
    const cid = card.id;
    const ownedVariants = variantsByCard[cid] || [];

    let evalTargets = [];
    if (scope === "carry") {
      evalTargets = ownedVariants.filter((w) => carrySet.has(w.wallet_id));
    } else if (scope === "wallet" || (!scope && onlyMyWallet)) {
      evalTargets = ownedVariants;
    } else {
      evalTargets = ownedVariants.length > 0 ? ownedVariants : [null];
    }

    for (const walletItem of evalTargets) {
      const inWallet = Boolean(walletItem);
      const wid = walletItem ? walletItem.wallet_id : cid;
      const inCarry = Boolean(walletItem && carrySet.has(walletItem.wallet_id));
      const userNetwork = walletItem?.selected_network || card.networks[0];
      const userTier = walletItem?.selected_tier || card.tiers[0];
      const walletNotes = walletItem?.notes || "";
      const bankRegUrl = card.bank_registration_url || card.official_url;

      const baseCandidates = [];
      const overrideCandidates = [];
      const additiveCandidates = [];
      const conditionalHints = [];
      const expiredWarnings = [];

      for (const p of promosByCard[cid] || []) {
        if (p.is_active === false) continue;
        const { status, days_left } = evaluatePromoStatus(p.valid_from, p.valid_to, refDateStr);
        const chanOk = p.channel === "all" || p.channel === channel;
        const regOk =
          p.region === "all" ||
          p.region === region ||
          (p.region === "overseas" && region === "japan_korea");

        const q = merchantQuery.toLowerCase();
        let merchOk = false;
        const kws = p.merchant_keywords || [];
        const cats = p.merchant_categories || ["all"];
        if (kws.length > 0) {
          if (q && kws.some((kw) => q.includes(kw.toLowerCase()) || kw.toLowerCase().includes(q))) {
            merchOk = true;
          } else if (!q && ["gas", "delivery", "telecom"].includes(merchantCategory) && cats.includes(merchantCategory)) {
            merchOk = true;
          }
        } else {
          merchOk = cats.includes("all") || cats.includes(merchantCategory);
        }

        if (status === "expired") {
          if (chanOk && regOk && merchOk && p.promo_type !== "base") {
            expiredWarnings.push(`「${p.title}」已於 ${p.valid_to} 到期，建議更新最新公告`);
          }
          continue;
        }
        if (status === "upcoming" || !chanOk || !regOk || !merchOk) continue;

        const blockers = [];
        if (p.network_restriction && p.network_restriction !== userNetwork) {
          blockers.push(`限 ${p.network_restriction} 卡別（此卡為 ${userNetwork}）`);
        }
        if (p.tier_restriction && !String(userTier).includes(p.tier_restriction)) {
          blockers.push(`限 ${p.tier_restriction} 等級（此卡為 ${userTier}）`);
        }
        const pms = p.payment_methods || ["all"];
        if (!pms.includes("all") && !pms.includes(paymentMethod)) {
          const needPm = pms.map((m) => PM_LABELS[m] || m).join(" / ");
          blockers.push(`需改用「${needPm}」付款`);
        }
        if (p.min_spend && amountTwd < p.min_spend) {
          const diff = Math.round(p.min_spend - amountTwd);
          blockers.push(`單筆需滿 NT$${Number(p.min_spend).toLocaleString()}（尚差 NT$${diff.toLocaleString()}）`);
        }
        if (p.requires_registration && !includeReg && !p.user_registered) {
          blockers.push(`需預先登錄（${p.registration_info || "請至官網登錄"}）`);
        }

        const cinfo = ratesMap[p.reward_currency] || {
          display_name: p.reward_currency,
          unit_label: "點",
          twd_per_unit: 1.0,
        };
        const sinfo = buildSourceInfo(p.source_url, p.source_type, p.last_synced_at);

        if (blockers.length > 0) {
          conditionalHints.push({
            promo_id: p.id,
            title: p.title,
            rate_label: formatRateLabel(p, cinfo),
            reasons: blockers,
            valid_to: p.valid_to,
            requires_registration: Boolean(p.requires_registration),
            registration_url: p.registration_url || bankRegUrl,
            ...sinfo,
          });
          continue;
        }

        const calc = calcPromoUnits(p, amountTwd);
        const twdValue = Math.round(calc.earned_units * Number(cinfo.twd_per_unit) * 100) / 100;
        const evaluated = {
          promo: p,
          status,
          days_left,
          ...calc,
          twd_value: twdValue,
          currency_info: cinfo,
        };
        if (p.stacking_mode === "base") baseCandidates.push(evaluated);
        else if (p.stacking_mode === "override_base") overrideCandidates.push(evaluated);
        else additiveCandidates.push(evaluated);
      }

      const applied = [];
      const bestBase = baseCandidates.sort((a, b) => b.twd_value - a.twd_value)[0] || null;
      const bestOverride = overrideCandidates.sort((a, b) => b.twd_value - a.twd_value)[0] || null;
      if (bestOverride && (!bestBase || bestOverride.twd_value >= bestBase.twd_value)) {
        applied.push(bestOverride);
      } else if (bestBase) {
        applied.push(bestBase);
      }
      for (const item of additiveCandidates) applied.push(item);

      const origMap = {};
      let grossTwd = 0;
      let waivesOverseasFee = false;
      const breakdown = [];
      const warnings = [...expiredWarnings];

      for (const item of applied) {
        const p = item.promo;
        const cinfo = item.currency_info;
        const ccode = p.reward_currency;
        if (p.waives_overseas_fee) waivesOverseasFee = true;
        if (!origMap[ccode]) {
          origMap[ccode] = {
            currency_code: ccode,
            display_name: cinfo.display_name,
            unit_label: cinfo.unit_label,
            twd_per_unit: Number(cinfo.twd_per_unit),
            amount: 0,
            twd_equivalent: 0,
          };
        }
        origMap[ccode].amount = Math.round((origMap[ccode].amount + item.earned_units) * 100) / 100;
        origMap[ccode].twd_equivalent = Math.round((origMap[ccode].twd_equivalent + item.twd_value) * 100) / 100;
        grossTwd += item.twd_value;

        const alerts = [];
        if (p.requires_registration) {
          if (p.user_registered) {
            alerts.push("已標記完成登錄");
          } else {
            const msg = p.registration_info ? `需預先登錄：${p.registration_info}` : "需預先登錄活動";
            alerts.push(msg);
            warnings.push(msg);
          }
        }
        if (item.hit_cap) {
          const periodLabel = p.cap_period === "per_tx" ? "每筆" : p.cap_period === "quarterly" ? "每季" : "每月";
          let capMsg = `已達${periodLabel}回饋上限 ${p.cap_original_units} ${cinfo.unit_label}`;
          if (item.ceiling_twd) capMsg += `（最佳刷卡上限約 NT$${item.ceiling_twd.toLocaleString()}）`;
          alerts.push(capMsg);
          warnings.push(capMsg);
        }
        if (item.status === "expiring_soon") {
          const expMsg = `活動倒數 ${item.days_left} 天到期（至 ${p.valid_to}）`;
          alerts.push(expMsg);
          warnings.push(expMsg);
        }

        const sinfo = buildSourceInfo(p.source_url, p.source_type, p.last_synced_at);
        breakdown.push({
          promo_id: p.id,
          title: p.title,
          promo_type: p.promo_type,
          rate_label: formatRateLabel(p, cinfo),
          earned_units: item.earned_units,
          currency_code: ccode,
          currency_name: cinfo.display_name,
          unit_label: cinfo.unit_label,
          twd_per_unit: Number(cinfo.twd_per_unit),
          twd_equivalent: item.twd_value,
          requires_registration: Boolean(p.requires_registration),
          user_registered: Boolean(p.user_registered),
          registration_info: p.registration_info || "",
          registration_url: p.registration_url || bankRegUrl,
          valid_to: p.valid_to,
          days_left: item.days_left,
          status: item.status,
          hit_cap: item.hit_cap,
          ceiling_twd: item.ceiling_twd,
          exclusions: p.exclusions || "",
          alerts,
          ...sinfo,
        });
      }

      const overseasFeeTwd = isOverseas && deductFee && !waivesOverseasFee ? Math.round(amountTwd * 0.015 * 100) / 100 : 0;
      const netTwd = Math.round((grossTwd - overseasFeeTwd) * 100) / 100;
      const grossRatePct = Math.round((grossTwd / amountTwd) * 10000) / 100;
      const netRatePct = Math.round((netTwd / amountTwd) * 10000) / 100;

      results.push({
        wallet_id: wid,
        card_id: cid,
        bank_id: card.bank_id,
        bank_short_name: card.bank_short_name,
        bank_accent_color: card.bank_accent_color,
        bank_registration_url: bankRegUrl,
        card_name: card.name,
        category: card.category,
        accent_color: card.accent_color,
        in_wallet: inWallet,
        in_carry: inCarry,
        selected_network: userNetwork,
        selected_tier: userTier,
        wallet_notes: walletNotes,
        primary_currency: card.primary_currency,
        original_rewards: Object.values(origMap),
        gross_twd: Math.round(grossTwd * 100) / 100,
        gross_rate_pct: grossRatePct,
        overseas_fee_twd: overseasFeeTwd,
        waives_overseas_fee: waivesOverseasFee,
        net_twd: netTwd,
        net_rate_pct: netRatePct,
        requires_any_registration: breakdown.some((b) => b.requires_registration && !b.user_registered),
        has_expiring_soon: breakdown.some((b) => b.status === "expiring_soon"),
        has_cap_hit: breakdown.some((b) => b.hit_cap),
        breakdown,
        warnings: [...new Set(warnings)],
        conditional_hints: conditionalHints.slice(0, 3),
        official_url: card.official_url,
      });
    }
  }

  results.sort((a, b) => {
    if (b.net_twd !== a.net_twd) return b.net_twd - a.net_twd;
    const regA = a.requires_any_registration ? 0 : 1;
    const regB = b.requires_any_registration ? 0 : 1;
    if (regB !== regA) return regB - regA;
    return b.gross_twd - a.gross_twd;
  });

  return {
    reference_date: refDateStr,
    scenario: { channel, region, amount_twd: amountTwd, payment_method: paymentMethod, merchant_category: merchantCategory, merchant_query: merchantQuery },
    total_compared: results.length,
    recommendations: results,
    active_profile: activeProfile,
  };
}

function parsePromoDeterministicJs(text, cardId, defaultCurrency, sourceUrl, bankRegUrl) {
  const clean = String(text || "").trim();
  const dateMatches = [...clean.matchAll(/(202[5-9])[\/\-.](\d{1,2})[\/\-.](\d{1,2})/g)];
  let validFrom = todayIso();
  let validTo = "2026-12-31";
  if (dateMatches.length >= 2) {
    const a = dateMatches[0];
    const b = dateMatches[1];
    validFrom = `${a[1]}-${a[2].padStart(2, "0")}-${a[3].padStart(2, "0")}`;
    validTo = `${b[1]}-${b[2].padStart(2, "0")}-${b[3].padStart(2, "0")}`;
  } else if (dateMatches.length === 1) {
    const a = dateMatches[0];
    validTo = `${a[1]}-${a[2].padStart(2, "0")}-${a[3].padStart(2, "0")}`;
  }

  const requiresReg = /登錄|名額|限量|額滿/.test(clean);
  const minMatch = clean.match(/滿\s*(?:NT\$|新台幣)?\s*([\d,]+)\s*元?/);
  const minSpend = minMatch ? Number(minMatch[1].replaceAll(",", "")) : 0;
  const capMatch = clean.match(/(?:上限|最高(?:回饋)?)\s*(?:NT\$)?\s*([\d,]+)\s*(?:元|點|哩|小樹點|現金點|刷卡金)/);
  const capUnits = capMatch ? Number(capMatch[1].replaceAll(",", "")) : null;

  let region = "all";
  if (/日本|韓國|日韓/.test(clean)) region = "japan_korea";
  else if (/海外|國外|外幣/.test(clean)) region = "overseas";
  else if (/國內|台灣/.test(clean)) region = "domestic";

  let channel = "all";
  if (/線上|網購|APP|網路/.test(clean) && !/實體/.test(clean)) channel = "online";
  else if (/實體|門市/.test(clean) && !/網購|線上/.test(clean)) channel = "physical";

  let rateType = "percent";
  let rateValue = 0;
  const pctMatch = clean.match(/(\d+(?:\.\d+)?)\s*%/);
  const discMatch = clean.match(/折\s*(?:NT\$)?\s*([\d,]+)\s*元?/);
  const mileMatch = clean.match(/每\s*(\d+)\s*元\s*1\s*哩/);
  if (pctMatch) {
    rateType = "percent";
    rateValue = Number(pctMatch[1]);
  } else if (discMatch) {
    rateType = "fixed_discount";
    rateValue = Number(discMatch[1].replaceAll(",", ""));
  } else if (mileMatch) {
    rateType = "per_twd";
    rateValue = Number(mileMatch[1]);
  }
  if (!rateValue) return [];

  return [
    {
      id: `parsed_${cardId}_${Date.now()}`,
      card_id: cardId,
      title: clean.slice(0, 36) + (clean.length > 36 ? "…" : ""),
      promo_type: "campaign",
      stacking_mode: "additive",
      rate_type: rateType,
      rate_value: rateValue,
      reward_currency: defaultCurrency,
      channel,
      region,
      payment_methods: ["all"],
      merchant_categories: ["all"],
      merchant_keywords: [],
      requires_registration: requiresReg,
      registration_info: requiresReg ? "依活動公告需至銀行官網登錄" : "",
      registration_url: bankRegUrl || sourceUrl,
      user_registered: false,
      min_spend: minSpend,
      cap_original_units: capUnits,
      cap_period: capUnits ? "monthly" : "unlimited",
      waives_overseas_fee: false,
      network_restriction: null,
      tier_restriction: null,
      exclusions: "",
      valid_from: validFrom,
      valid_to: validTo,
      source_url: sourceUrl,
      source_type: "text_parser",
      last_synced_at: nowIso(),
      is_active: true,
    },
  ];
}

async function handleOfflineApi(path, options = {}) {
  await ensureOfflineStore();
  const method = (options.method || "GET").toUpperCase();
  const body = options.body ? JSON.parse(options.body) : {};
  const urlObj = new URL(path, "https://cardwise.local");
  const pathname = urlObj.pathname;
  const { cards, ratesMap } = getEnrichedContext();

  if (pathname === "/api/health") {
    return {
      status: "ok",
      app_version: "2.4.0",
      mode: "offline_apk",
      db_path: "手機本機離線儲存（localStorage + 內建 33 銀行優惠包）",
      banks_count: store.banks.length,
      cards_count: store.cards.length,
      wallet_count: Object.keys(store.wallet).length,
      profiles_count: store.profiles.length,
      active_promos_count: store.promos.filter((p) => p.is_active !== false).length,
      last_synced_at: store.last_synced_at || "",
      gemini_ai_configured: false,
      server_date: todayIso(),
    };
  }

  if (pathname === "/api/banks") {
    const walletValues = Object.values(store.wallet);
    const cardBankMap = Object.fromEntries(store.cards.map((c) => [c.id, c.bank_id]));
    return store.banks
      .map((b) => {
        const bCards = store.cards.filter((c) => c.bank_id === b.id);
        const ownedCount = walletValues.filter((w) => cardBankMap[w.card_id] === b.id).length;
        return {
          ...b,
          card_count: bCards.length,
          owned_count: ownedCount,
        };
      })
      .sort((a, b) => b.owned_count - a.owned_count || b.card_count - a.card_count || a.id.localeCompare(b.id));
  }

  if (pathname === "/api/cards") {
    const bankId = urlObj.searchParams.get("bank_id");
    const variantsByCard = {};
    for (const w of Object.values(store.wallet)) {
      if (!variantsByCard[w.card_id]) variantsByCard[w.card_id] = [];
      variantsByCard[w.card_id].push(w);
    }
    return cards
      .filter((c) => !bankId || bankId === "all" || c.bank_id === bankId)
      .map((c) => {
        const variants = variantsByCard[c.id] || [];
        const plist = store.promos.filter((p) => p.card_id === c.id && p.is_active !== false);
        const cinfo = ratesMap[c.primary_currency] || { display_name: c.primary_currency, twd_per_unit: 1 };
        return {
          ...c,
          primary_currency_name: cinfo.display_name,
          primary_currency_rate: cinfo.twd_per_unit,
          in_wallet: variants.length > 0,
          wallet_count: variants.length,
          wallet_variants: variants,
          wallet: variants[0] || null,
          promo_count: plist.length,
          expiring_promo_count: plist.filter((p) => evaluatePromoStatus(p.valid_from, p.valid_to).status === "expiring_soon").length,
          registration_promo_count: plist.filter((p) => p.requires_registration).length,
        };
      });
  }

  if (pathname === "/api/wallet" && method === "GET") {
    const cardMap = Object.fromEntries(cards.map((c) => [c.id, c]));
    return Object.values(store.wallet)
      .filter((w) => cardMap[w.card_id])
      .map((w) => {
        const c = cardMap[w.card_id];
        const cinfo = ratesMap[c.primary_currency] || { display_name: c.primary_currency };
        return { ...w, card: c, primary_currency_name: cinfo.display_name };
      })
      .sort((a, b) => a.card.sort_order - b.card.sort_order || a.selected_network.localeCompare(b.selected_network));
  }

  if (pathname === "/api/wallet" && method === "POST") {
    const newWid = makeWalletId(body.card_id, body.selected_network, body.selected_tier);
    const oldWid = body.old_wallet_id;
    if (oldWid && oldWid !== newWid) {
      if (store.wallet[newWid]) {
        throw new Error(`您已持有「${body.selected_network} · ${body.selected_tier}」，請選擇其他卡種或卡等`);
      }
      const prev = store.wallet[oldWid];
      delete store.wallet[oldWid];
      store.wallet[newWid] = {
        wallet_id: newWid,
        card_id: body.card_id,
        selected_network: body.selected_network,
        selected_tier: body.selected_tier,
        is_active: 1,
        monthly_spent_twd: Number(body.monthly_spent_twd || prev?.monthly_spent_twd || 0),
        notes: body.notes ?? prev?.notes ?? "",
        added_at: prev?.added_at || nowIso(),
      };
      for (const prof of store.profiles) {
        prof.wallet_ids = (prof.wallet_ids || []).map((id) => (id === oldWid ? newWid : id));
      }
    } else {
      store.wallet[newWid] = {
        wallet_id: newWid,
        card_id: body.card_id,
        selected_network: body.selected_network,
        selected_tier: body.selected_tier,
        is_active: 1,
        monthly_spent_twd: Number(body.monthly_spent_twd || 0),
        notes: body.notes || "",
        added_at: store.wallet[newWid]?.added_at || nowIso(),
      };
    }
    saveStore();
    return { ok: true, wallet_id: newWid, card_id: body.card_id };
  }

  if (pathname.startsWith("/api/wallet/") && method === "DELETE") {
    const wid = decodeURIComponent(pathname.replace("/api/wallet/", ""));
    if (store.wallet[wid]) {
      delete store.wallet[wid];
    } else {
      for (const [k, v] of Object.entries(store.wallet)) {
        if (v.card_id === wid) delete store.wallet[k];
      }
    }
    for (const prof of store.profiles) {
      prof.wallet_ids = (prof.wallet_ids || []).filter((id) => store.wallet[id]);
    }
    saveStore();
    return { ok: true, wallet_id: wid };
  }

  if (pathname === "/api/profiles" && method === "GET") {
    return getProfilesWithCounts();
  }

  if (pathname === "/api/profiles" && method === "POST") {
    const pid = `profile_${Date.now()}`;
    if (body.set_active !== false) {
      store.profiles.forEach((p) => (p.is_active = false));
    }
    const ownedSet = new Set(Object.keys(store.wallet));
    const targets = body.wallet_ids || body.card_ids || [];
    store.profiles.push({
      id: pid,
      name: String(body.name || "新卡包").trim(),
      icon: body.icon || "🎒",
      is_active: body.set_active !== false,
      created_at: nowIso(),
      wallet_ids: targets.filter((id) => ownedSet.has(id)),
    });
    saveStore();
    return { ok: true, id: pid, profiles: getProfilesWithCounts() };
  }

  if (pathname.match(/^\/api\/profiles\/[^/]+\/toggle-card$/) && method === "POST") {
    const pid = decodeURIComponent(pathname.split("/")[3]);
    const prof = store.profiles.find((p) => p.id === pid);
    if (!prof) throw new Error("找不到出門卡包");
    let wid = body.wallet_id;
    if (!wid && body.card_id) {
      wid = Object.values(store.wallet).find((w) => w.card_id === body.card_id)?.wallet_id;
    }
    if (!wid || !store.wallet[wid]) throw new Error("請先加入「我擁有的卡」");
    prof.wallet_ids = prof.wallet_ids || [];
    const idx = prof.wallet_ids.indexOf(wid);
    let included = false;
    if (idx >= 0) {
      prof.wallet_ids.splice(idx, 1);
    } else {
      prof.wallet_ids.push(wid);
      included = true;
    }
    saveStore();
    return { ok: true, included, profiles: getProfilesWithCounts() };
  }

  if (pathname.startsWith("/api/profiles/") && method === "PUT") {
    const pid = decodeURIComponent(pathname.replace("/api/profiles/", ""));
    const prof = store.profiles.find((p) => p.id === pid);
    if (!prof) throw new Error("找不到出門卡包");
    if (body.name != null) prof.name = String(body.name).trim();
    if (body.icon != null) prof.icon = body.icon;
    if (body.is_active === true) {
      store.profiles.forEach((p) => (p.is_active = p.id === pid));
    }
    const targetIds = body.wallet_ids !== undefined ? body.wallet_ids : body.card_ids;
    if (Array.isArray(targetIds)) {
      const ownedSet = new Set(Object.keys(store.wallet));
      prof.wallet_ids = targetIds.filter((id) => ownedSet.has(id));
    }
    saveStore();
    return { ok: true, profiles: getProfilesWithCounts() };
  }

  if (pathname.startsWith("/api/profiles/") && method === "DELETE") {
    const pid = decodeURIComponent(pathname.replace("/api/profiles/", ""));
    if (store.profiles.length <= 1) throw new Error("至少需保留一個出門卡包設定");
    const idx = store.profiles.findIndex((p) => p.id === pid);
    if (idx < 0) throw new Error("找不到出門卡包");
    const wasActive = store.profiles[idx].is_active;
    store.profiles.splice(idx, 1);
    if (wasActive && store.profiles[0]) store.profiles[0].is_active = true;
    saveStore();
    return { ok: true, profiles: getProfilesWithCounts() };
  }

  if (pathname === "/api/currency-rates" && method === "GET") {
    return [...store.currency_rates].sort((a, b) => b.twd_per_unit - a.twd_per_unit);
  }

  if (pathname === "/api/currency-rates/reset" && method === "POST") {
    store.currency_rates.forEach((r) => (r.twd_per_unit = r.default_twd_per_unit));
    saveStore();
    return { ok: true };
  }

  if (pathname.startsWith("/api/currency-rates/") && method === "PUT") {
    const code = decodeURIComponent(pathname.replace("/api/currency-rates/", ""));
    const rate = store.currency_rates.find((r) => r.currency_code === code);
    if (!rate) throw new Error("找不到回饋幣別");
    rate.twd_per_unit = Math.round(Number(body.twd_per_unit) * 10000) / 10000;
    saveStore();
    return { ok: true, currency_code: code, twd_per_unit: rate.twd_per_unit };
  }

  if (pathname === "/api/promos" && method === "GET") {
    const cardMap = Object.fromEntries(cards.map((c) => [c.id, c]));
    const ownedCardIds = new Set(Object.values(store.wallet).map((w) => w.card_id));
    return store.promos
      .filter((p) => p.is_active !== false)
      .map((p) => {
        const card = cardMap[p.card_id];
        const cinfo = ratesMap[p.reward_currency] || { display_name: p.reward_currency, unit_label: "點", twd_per_unit: 1 };
        const st = evaluatePromoStatus(p.valid_from, p.valid_to);
        const sinfo = buildSourceInfo(p.source_url, p.source_type, p.last_synced_at);
        return {
          ...p,
          ...st,
          ...sinfo,
          registration_url: p.registration_url || card?.bank_registration_url || card?.official_url || "",
          bank_id: card?.bank_id || "",
          bank_short_name: card?.bank_short_name || "",
          bank_accent_color: card?.bank_accent_color || "#097267",
          card_name: card?.name || p.card_id,
          card_accent: card?.accent_color || "#097267",
          in_wallet: ownedCardIds.has(p.card_id),
          currency_name: cinfo.display_name,
          unit_label: cinfo.unit_label,
          twd_per_unit: cinfo.twd_per_unit,
        };
      })
      .sort((a, b) => a.days_left - b.days_left || Number(b.requires_registration) - Number(a.requires_registration));
  }

  if (pathname.startsWith("/api/promos/") && method === "PATCH") {
    const pid = decodeURIComponent(pathname.replace("/api/promos/", ""));
    const promo = store.promos.find((p) => p.id === pid);
    if (!promo) throw new Error("找不到優惠規則");
    if (body.user_registered !== undefined) promo.user_registered = Boolean(body.user_registered);
    if (body.is_active !== undefined) promo.is_active = Boolean(body.is_active);
    saveStore();
    return { ok: true, promo_id: pid };
  }

  if (pathname.startsWith("/api/promos/") && method === "DELETE") {
    const pid = decodeURIComponent(pathname.replace("/api/promos/", ""));
    store.promos = store.promos.filter((p) => p.id !== pid);
    saveStore();
    return { ok: true };
  }

  if (pathname === "/api/recommend" && method === "POST") {
    return localRecommend(body);
  }

  if (pathname === "/api/sync/all" && method === "POST") {
    const now = nowIso();
    const remoteUrl = String(body.remote_bundle_url || "").trim();
    if (remoteUrl) {
      try {
        const res = await fetch(remoteUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bundle = await res.json();
        if (!bundle || !Array.isArray(bundle.cards)) throw new Error("JSON 格式不符");
        const regMap = Object.fromEntries(store.promos.map((p) => [p.id, Boolean(p.user_registered)]));
        store.banks = bundle.banks || store.banks;
        store.cards = bundle.cards || store.cards;
        if (Array.isArray(bundle.currency_rates)) {
          const curMap = Object.fromEntries(store.currency_rates.map((r) => [r.currency_code, r.twd_per_unit]));
          store.currency_rates = bundle.currency_rates.map((r) => ({
            ...r,
            twd_per_unit: curMap[r.currency_code] ?? r.twd_per_unit,
          }));
        }
        const customPromos = store.promos.filter((p) => p.source_type === "manual" || p.source_type === "text_parser");
        const mergedPromos = (bundle.promos || []).map((p) => ({
          ...p,
          user_registered: regMap[p.id] ?? Boolean(p.user_registered),
          last_synced_at: now,
        }));
        const ids = new Set(mergedPromos.map((p) => p.id));
        for (const cp of customPromos) {
          if (!ids.has(cp.id)) mergedPromos.push(cp);
        }
        store.promos = mergedPromos;
        store.last_synced_at = now;
        const msg = `已從雲端優惠庫更新全台 ${store.banks.length} 家銀行、${store.cards.length} 張卡、${store.promos.length} 條優惠！`;
        store.sync_logs.unshift({ id: Date.now(), card_id: null, card_name: null, status: "success", mode: "remote_bundle", url_fetched: remoteUrl, rules_extracted: store.promos.length, message: msg, created_at: now });
        saveStore();
        return { ok: true, status: "success", mode: "remote_bundle", message: msg };
      } catch (err) {
        const msg = `遠端優惠庫下載失敗（${err.message}），已保留本機離線資料庫。`;
        store.sync_logs.unshift({ id: Date.now(), card_id: null, card_name: null, status: "fallback", mode: "remote_bundle", url_fetched: remoteUrl, rules_extracted: 0, message: msg, created_at: now });
        saveStore();
        return { ok: false, status: "fallback", mode: "remote_bundle", message: msg };
      }
    }
    store.last_synced_at = now;
    const msg = `已完成本機離線資料庫核對（全台 ${store.banks.length} 家銀行、${store.cards.length} 張卡、${store.promos.length} 條優惠）。如需從雲端抓取最新優惠，請輸入遠端 JSON 網址或使用「解析條文」。`;
    store.sync_logs.unshift({ id: Date.now(), card_id: null, card_name: null, status: "success", mode: "offline_verified", url_fetched: "", rules_extracted: 0, message: msg, created_at: now });
    saveStore();
    return { ok: true, status: "success", mode: "offline_verified", message: msg };
  }

  if (pathname.match(/^\/api\/cards\/[^/]+\/sync$/) && method === "POST") {
    const cid = decodeURIComponent(pathname.split("/")[3]);
    const card = cards.find((c) => c.id === cid);
    const cnt = store.promos.filter((p) => p.card_id === cid && p.is_active !== false).length;
    const msg = `本機離線模式目前維持 ${card?.name || cid} 的 ${cnt} 條已驗證規則；你可以點「+ 解析條文」貼上官網最新公告即時新增！`;
    store.sync_logs.unshift({ id: Date.now(), card_id: cid, card_name: card?.name || cid, status: "fallback", mode: "offline_cache", url_fetched: card?.official_url || "", rules_extracted: 0, message: msg, created_at: nowIso() });
    saveStore();
    return { ok: false, status: "fallback", mode: "offline_cache", message: msg };
  }

  if (pathname === "/api/parse-promo" && method === "POST") {
    const card = cards.find((c) => c.id === body.card_id);
    if (!card) throw new Error("找不到指定信用卡");
    const rules = parsePromoDeterministicJs(
      body.raw_text,
      body.card_id,
      card.primary_currency,
      body.url || card.official_url,
      card.bank_registration_url
    );
    if (body.save_to_db && rules.length > 0) {
      for (const r of rules) store.promos.push(r);
      store.sync_logs.unshift({
        id: Date.now(),
        card_id: card.id,
        card_name: card.name,
        status: "success",
        mode: "text_parser",
        url_fetched: body.url || card.official_url,
        rules_extracted: rules.length,
        message: `已從條文解析並離線儲存 ${rules.length} 條優惠規則`,
        created_at: nowIso(),
      });
      saveStore();
    }
    return {
      ok: true,
      mode: "text_parser",
      saved: Boolean(body.save_to_db && rules.length > 0),
      rules_count: rules.length,
      rules,
      message: rules.length ? `解析完成，共辨識出 ${rules.length} 條規則` : "未能辨識出回饋百分比或折扣數字，請確認包含例如「5%」或「滿500折100」。",
    };
  }

  if (pathname === "/api/sync-logs") {
    return store.sync_logs.slice(0, 25);
  }

  if (pathname === "/api/backup/export") {
    return {
      exported_at: nowIso(),
      version: "2.1",
      wallet: Object.values(store.wallet),
      profiles: getProfilesWithCounts(),
      currency_rates: store.currency_rates,
      promos: store.promos,
    };
  }

  if (pathname === "/api/backup/import" && method === "POST") {
    if (Array.isArray(body.wallet)) {
      store.wallet = {};
      for (const w of body.wallet) {
        const wid = w.wallet_id || makeWalletId(w.card_id, w.selected_network, w.selected_tier);
        store.wallet[wid] = { ...w, wallet_id: wid };
      }
    }
    if (Array.isArray(body.profiles) && body.profiles.length > 0) {
      store.profiles = body.profiles;
      migrateLegacyOfflineWallet(store);
    }
    if (Array.isArray(body.currency_rates)) {
      const m = Object.fromEntries(body.currency_rates.map((r) => [r.currency_code, r.twd_per_unit]));
      store.currency_rates.forEach((r) => {
        if (m[r.currency_code] != null) r.twd_per_unit = Number(m[r.currency_code]);
      });
    }
    if (Array.isArray(body.promos)) {
      store.promos = body.promos;
    }
    saveStore();
    return { ok: true };
  }

  throw new Error(`離線引擎尚未實作路由：${method} ${pathname}`);
}

export async function detectRuntimeMode() {
  if (runtimeMode) return runtimeMode;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1400);
    const res = await fetch("/api/health", { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && data.status === "ok") {
        runtimeMode = "server";
        return runtimeMode;
      }
    }
  } catch {
    // Fallback to offline APK engine
  }
  runtimeMode = "offline_apk";
  await ensureOfflineStore();
  return runtimeMode;
}

export function getRuntimeMode() {
  return runtimeMode || "offline_apk";
}

export async function api(path, options = {}) {
  const mode = await detectRuntimeMode();
  if (mode === "server") {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `請求失敗 (${res.status})`);
    return data;
  }
  return handleOfflineApi(path, options);
}
