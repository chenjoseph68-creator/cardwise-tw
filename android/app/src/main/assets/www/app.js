import { api, detectRuntimeMode, getRuntimeMode } from "./offline_engine.js";

const APP_VERSION = "2.5.0";

function getAppVersionInfo() {
  try {
    if (window.CardWiseNative && typeof window.CardWiseNative.getVersionName === "function") {
      const name = window.CardWiseNative.getVersionName() || APP_VERSION;
      const code =
        typeof window.CardWiseNative.getVersionCode === "function"
          ? window.CardWiseNative.getVersionCode()
          : null;
      return {
        version: name,
        build: code,
        isNativeApk: true,
        label: code ? `v${name}（Build ${code} · Android 固定簽章版）` : `v${name}（Android 版）`,
      };
    }
  } catch {
    // Fallback to web/bundle version
  }
  const v = state?.health?.app_version || APP_VERSION;
  return {
    version: v,
    build: null,
    isNativeApk: false,
    label: `v${v}（${getRuntimeMode() === "offline_apk" ? "離線版" : "網頁伺服器版"}）`,
  };
}

const CUSTOM_TIER_VALUE = "__custom_tier__";

// Per-card explicit network -> tier mapping (preserves discontinued/legacy & top tiers for existing holders)
const CARD_NETWORK_TIERS = {
  ctbc_linepay: {
    VISA: ["御璽卡", "商務御璽卡", "鼎極無限卡"],
    JCB: ["晶緻卡", "極緻卡"],
    Mastercard: ["鈦金卡", "商務鈦金卡", "世界卡", "世界之極卡"],
  },
  ctbc_uniopen: {
    Mastercard: ["鈦金卡", "商務鈦金卡", "世界卡"],
    VISA: ["御璽卡", "商務御璽卡", "無限卡"],
  },
};

const TIER_OPTION_ANNOTATIONS = {
  "ctbc_linepay::VISA::鼎極無限卡": "鼎極無限卡（邀請制）",
  "ctbc_linepay::JCB::晶緻卡": "晶緻卡（2026/6停辦・舊戶可用）",
  "ctbc_linepay::JCB::極緻卡": "極緻卡（2026/1停辦・舊戶可用）",
};

function formatTierOptionLabel(cardId, network, tier) {
  return TIER_OPTION_ANNOTATIONS[`${cardId}::${network}::${tier}`] || tier;
}

function splitAtomicTiers(rawTiers) {
  const out = [];
  const seen = new Set();
  for (const raw of rawTiers || []) {
    for (const part of String(raw).split("/")) {
      let t = part.trim();
      if (!t) continue;
      if (t === "無限") t = "無限卡";
      else if (t === "世界") t = "世界卡";
      else if (t === "御璽") t = "御璽卡";
      else if (t === "鈦金") t = "鈦金卡";
      else if (t === "晶緻") t = "晶緻卡";
      else if (t === "極緻") t = "極緻卡";
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
}

function tierMatchesNetwork(tier, network) {
  const net = String(network || "").toUpperCase();
  const isVisaOnly = /御璽|無限/.test(tier);
  const isMcOnly = /鈦金|鈦商|世界/.test(tier);
  const isJcbOnly = /晶緻|極緻/.test(tier);
  const isAeOnly = /簽帳白金|信用白金/.test(tier);

  if (isVisaOnly) return net === "VISA";
  if (isMcOnly) return net === "MASTERCARD";
  if (isJcbOnly) return net === "JCB";
  if (isAeOnly) return net === "AMERICAN EXPRESS" || net === "AE" || net === "AMEX";
  // Generic tiers (白金卡, 普卡, 鼎極卡, 輕旅卡, 里享卡, 簽帳金融卡) belong to any network of the card
  return true;
}

function getTiersForNetwork(card, network) {
  if (CARD_NETWORK_TIERS[card.id]?.[network]) {
    return CARD_NETWORK_TIERS[card.id][network];
  }
  const atomic = splitAtomicTiers(card.tiers);
  const filtered = atomic.filter((t) => tierMatchesNetwork(t, network));
  if (filtered.length > 0) return filtered;

  // Fallback default tier for that network if card metadata omitted its network-specific name
  const net = String(network || "").toUpperCase();
  if (net === "JCB") return ["晶緻卡"];
  if (net === "MASTERCARD") return ["鈦金卡"];
  if (net === "VISA") return ["御璽卡"];
  return atomic.length > 0 ? atomic : ["一般卡"];
}

function isTopTierLabel(tier) {
  return /無限|世界|極緻|鼎極|鼎尊|世界之極/.test(String(tier || ""));
}

function pickMatchingTierForNetwork(card, newNetwork, prevTier, ownedSet = new Set()) {
  const validTiers = getTiersForNetwork(card, newNetwork);
  if (validTiers.includes(prevTier) && !ownedSet.has(`${newNetwork}::${prevTier}`)) {
    return prevTier;
  }
  const wantTop = isTopTierLabel(prevTier);
  const levelMatch = validTiers.find(
    (t) => isTopTierLabel(t) === wantTop && !ownedSet.has(`${newNetwork}::${t}`)
  );
  if (levelMatch) return levelMatch;
  const anyUnowned = validTiers.find((t) => !ownedSet.has(`${newNetwork}::${t}`));
  return anyUnowned || validTiers[0];
}

const PAYMENT_LABELS = {
  physical_card: "實體刷卡",
  apple_google_pay: "Apple/Google Pay",
  line_pay: "LINE Pay",
  jko_pay: "街口支付",
  taishin_pay: "台新 Pay",
  icash_pay: "icash Pay",
  pi_wallet: "Pi 拍錢包",
  cpc_pay: "中油 Pay",
  hami_pay: "Hami Pay",
  other_wallet: "其他行動支付",
};

const CATEGORY_LABELS = {
  general: "一般消費",
  dining: "餐飲美食",
  convenience: "超商量販",
  department: "百貨購物",
  travel_hotel: "旅遊飯店",
  ecommerce: "網路購物",
  gas: "加油站",
  delivery: "外送平台",
  telecom: "電信費",
  transit: "大眾交通",
  entertainment: "影城娛樂",
};

const PRESETS = {
  dining: { channel: "physical", region: "domestic", payment_method: "physical_card", merchant_category: "dining", merchant_query: "", amount_twd: 1200 },
  convenience: { channel: "physical", region: "domestic", payment_method: "apple_google_pay", merchant_category: "convenience", merchant_query: "7-ELEVEN", amount_twd: 200 },
  ecommerce: { channel: "online", region: "domestic", payment_method: "physical_card", merchant_category: "ecommerce", merchant_query: "momo", amount_twd: 3000 },
  line_pay: { channel: "physical", region: "domestic", payment_method: "line_pay", merchant_category: "general", merchant_query: "", amount_twd: 1000 },
  japan_korea: { channel: "physical", region: "japan_korea", payment_method: "physical_card", merchant_category: "general", merchant_query: "", amount_twd: 5000 },
  department: { channel: "physical", region: "domestic", payment_method: "apple_google_pay", merchant_category: "department", merchant_query: "SOGO", amount_twd: 5000 },
  gas: { channel: "physical", region: "domestic", payment_method: "cpc_pay", merchant_category: "gas", merchant_query: "中油", amount_twd: 1500 },
  subscription: { channel: "online", region: "overseas", payment_method: "physical_card", merchant_category: "entertainment", merchant_query: "ChatGPT", amount_twd: 650 },
};

const POPULAR_BANK_IDS = ["ctbc", "esun", "cathay", "fubon", "taishin", "sinopac", "dbs", "huanan", "ubot", "hsbc", "firstbank", "mega"];

const state = {
  health: null,
  banks: [],
  cards: [],
  walletItems: [], // Every owned card variant (wallet_id, card_id, selected_network, selected_tier, card)
  profiles: [],
  rates: [],
  promos: [],
  logs: [],
  expandedCards: new Set(),
  activePreset: null,
  advancedOpen: false,
  walletMode: "carry", // "carry" | "owned"
  scenario: {
    scope: "carry", // "carry" | "wallet" | "all"
    profile_id: null,
    channel: "physical",
    region: "domestic",
    amount_twd: 1500,
    payment_method: "physical_card",
    merchant_category: "general",
    merchant_query: "",
    include_registration_promos: true,
    deduct_overseas_fee: true,
    only_my_wallet: true,
  },
  walletFilterBank: "all",
  walletFilterCat: "all",
  walletSearch: "",
  carrySearch: "",
  promoFilter: "wallet",
  promoFilterBank: "all",
  lastParsedPreview: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtNum(val, decimals = 1) {
  const n = Number(val || 0);
  if (Number.isInteger(n)) return n.toLocaleString("zh-TW");
  return Number(n.toFixed(decimals)).toLocaleString("zh-TW");
}

function showToast(msg, duration = 2800) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), duration);
}

function getActiveProfile() {
  if (state.scenario.profile_id) {
    const found = state.profiles.find((p) => p.id === state.scenario.profile_id);
    if (found) return found;
  }
  return state.profiles.find((p) => p.is_active) || state.profiles[0] || null;
}

function pickNextUnownedCombo(card) {
  const owned = new Set(
    (card.wallet_variants || []).map((v) => `${v.selected_network}::${v.selected_tier}`)
  );
  // Pass 1: pick the first tier of each unowned network (e.g. LINE Pay VISA -> JCB -> Mastercard)
  for (const net of card.networks) {
    const validTiers = getTiersForNetwork(card, net);
    const hasNetwork = (card.wallet_variants || []).some((v) => v.selected_network === net);
    if (!hasNetwork && validTiers[0] && !owned.has(`${net}::${validTiers[0]}`)) {
      return { network: net, tier: validTiers[0] };
    }
  }
  // Pass 2: pick additional valid tiers within each network (e.g. uniopen 世界卡, LINE Pay 極緻卡)
  for (const net of card.networks) {
    for (const tier of getTiersForNetwork(card, net)) {
      if (!owned.has(`${net}::${tier}`)) {
        return { network: net, tier };
      }
    }
  }
  return null;
}

// ---------- Data Loading ----------

async function refreshAll() {
  await detectRuntimeMode();
  const [health, banks, cards, walletItems, profiles, rates, promos, logs] = await Promise.all([
    api("/api/health"),
    api("/api/banks"),
    api("/api/cards"),
    api("/api/wallet"),
    api("/api/profiles"),
    api("/api/currency-rates"),
    api("/api/promos"),
    api("/api/sync-logs"),
  ]);
  state.health = health;
  state.banks = banks;
  state.cards = cards;
  state.walletItems = walletItems;
  state.profiles = profiles;
  state.rates = rates;
  state.promos = promos;
  state.logs = logs;

  const activeProf = getActiveProfile();
  if (activeProf) {
    state.scenario.profile_id = activeProf.id;
  }

  updateHeader();
  renderScopeAndProfiles();
  renderBankControls();
  renderCarryProfileView();
  renderWalletCatalog();
  renderPromosTab();
  renderSettingsTab();
  populateParserCardSelect();
  updateAdvancedSummary();
  await runRecommend();
}

function updateHeader() {
  const owned = state.walletItems.length;
  const activeProf = getActiveProfile();
  const carryCnt = activeProf?.card_count ?? 0;
  const bankCnt = state.banks.length || 33;
  const ver = getAppVersionInfo();
  const verEl = $("#app-version-pill");
  if (verEl) verEl.textContent = `v${ver.version}`;
  $("#header-subtitle").textContent = `${bankCnt} 行 · 持有 ${owned} 張 · 帶 ${carryCnt} 張`;
  const mode = getRuntimeMode();
  $("#offline-badge-text").textContent = mode === "offline_apk" ? "手機離線版" : "離線就緒";
}

function renderScopeAndProfiles() {
  const ownedCnt = state.walletItems.length;
  const activeProf = getActiveProfile();
  const carryCnt = activeProf?.card_count ?? 0;
  const bankCnt = state.banks.length || 33;

  $("#scope-btn-carry").textContent = `本次出門 (${carryCnt})`;
  $("#scope-btn-wallet").textContent = `我擁有的 (${ownedCnt})`;
  $("#scope-btn-all").textContent = `全台 ${bankCnt} 行`;

  $$("#seg-scope .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.scope === state.scenario.scope);
  });

  const showQuickBar = state.scenario.scope === "carry";
  $("#carry-quick-bar").classList.toggle("hidden", !showQuickBar);

  if (showQuickBar) {
    $("#carry-profile-pills").innerHTML = state.profiles
      .map(
        (p) => `
        <button type="button" class="tag-chip ${activeProf && p.id === activeProf.id ? "active" : ""}" data-quick-profile="${escHtml(p.id)}">
          ${escHtml(p.icon || "🎒")} ${escHtml(p.name)} (${p.card_count})
        </button>`
      )
      .join("");
  }
}

function renderBankControls() {
  const totalCards = state.cards.length;
  const bankMap = Object.fromEntries(state.banks.map((b) => [b.id, b]));

  const walletSel = $("#select-wallet-bank");
  walletSel.innerHTML = [
    `<option value="all">全部全台 ${state.banks.length} 家發卡銀行（共 ${totalCards} 張卡）</option>`,
    ...state.banks.map(
      (b) =>
        `<option value="${escHtml(b.id)}">${escHtml(b.name)}（${b.card_count} 張${b.owned_count ? ` · 持有 ${b.owned_count}` : ""}）</option>`
    ),
  ].join("");
  walletSel.value = state.walletFilterBank;

  const regLink = $("#link-bank-reg-page");
  if (state.walletFilterBank !== "all" && bankMap[state.walletFilterBank]?.registration_url) {
    regLink.href = bankMap[state.walletFilterBank].registration_url;
    regLink.classList.remove("hidden");
  } else {
    regLink.classList.add("hidden");
  }

  const quickBanks = [
    ...state.banks.filter((b) => b.owned_count > 0),
    ...POPULAR_BANK_IDS.map((id) => bankMap[id]).filter(Boolean),
  ];
  const seen = new Set();
  const dedupQuick = [];
  for (const b of quickBanks) {
    if (!seen.has(b.id)) {
      seen.add(b.id);
      dedupQuick.push(b);
    }
  }
  $("#chips-wallet-bank").innerHTML = [
    `<button type="button" class="filter-chip ${state.walletFilterBank === "all" ? "active" : ""}" data-bank="all">全部 (${totalCards})</button>`,
    ...dedupQuick.slice(0, 14).map(
      (b) =>
        `<button type="button" class="filter-chip ${state.walletFilterBank === b.id ? "active" : ""}" data-bank="${escHtml(b.id)}">${escHtml(b.short_name)} (${b.card_count})</button>`
    ),
  ].join("");

  const promoSel = $("#select-promo-bank");
  promoSel.innerHTML = [
    `<option value="all">全部全台 ${state.banks.length} 家銀行優惠</option>`,
    ...state.banks.map(
      (b) => `<option value="${escHtml(b.id)}">${escHtml(b.name)}${b.owned_count ? `（持有 ${b.owned_count} 張）` : ""}</option>`
    ),
  ].join("");
  promoSel.value = state.promoFilterBank;
}

function updateAdvancedSummary() {
  const pmLabel = PAYMENT_LABELS[state.scenario.payment_method] || state.scenario.payment_method;
  const catLabel = CATEGORY_LABELS[state.scenario.merchant_category] || state.scenario.merchant_category;
  const regText = state.scenario.include_registration_promos ? "含登錄" : "僅免登錄";
  const feeText = state.scenario.region !== "domestic" && state.scenario.deduct_overseas_fee ? " · 扣1.5%費" : "";
  $("#advanced-summary-text").textContent = `付款：${pmLabel} · 類別：${catLabel} · ${regText}${feeText}`;
  $("#advanced-chevron").textContent = state.advancedOpen ? "收起條件 ▴" : "進階條件 ▾";
  $("#btn-toggle-advanced").setAttribute("aria-expanded", String(state.advancedOpen));
  $("#advanced-drawer").classList.toggle("hidden", !state.advancedOpen);
}

// ---------- Tab 1: Recommendation Engine ----------

let recommendTimer = null;
function scheduleRecommend(immediate = false) {
  clearTimeout(recommendTimer);
  if (immediate) runRecommend();
  else recommendTimer = setTimeout(runRecommend, 130);
}

async function runRecommend() {
  const isOverseas = state.scenario.region !== "domestic";
  $("#wrap-overseas-fee").classList.toggle("hidden", !isOverseas);
  updateAdvancedSummary();

  const activeProf = getActiveProfile();
  const payload = {
    ...state.scenario,
    profile_id: activeProf?.id || null,
    only_my_wallet: state.scenario.scope !== "all",
  };

  try {
    const data = await api("/api/recommend", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    $("#ref-date-pill").textContent = data.reference_date.replaceAll("-", "/");

    let scopeText = "";
    if (state.scenario.scope === "carry") {
      const pname = data.active_profile?.name || "本次出門帶的卡";
      scopeText = `依「${pname}」比較 ${data.total_compared} 張卡`;
    } else if (state.scenario.scope === "wallet") {
      scopeText = `從我擁有的 ${data.total_compared} 張卡中推薦`;
    } else {
      scopeText = `跨全台 ${state.banks.length} 家銀行比較 ${data.total_compared} 張卡`;
    }
    const feeText = isOverseas && state.scenario.deduct_overseas_fee ? " · 已扣海外 1.5% 費" : "";
    $("#recommend-meta").textContent = `${scopeText}${feeText}`;
    renderRecommendations(data.recommendations);
  } catch (err) {
    $("#recommend-list").innerHTML = `<div class="empty-state">試算失敗：${escHtml(err.message)}</div>`;
  }
}

function renderRecommendations(items) {
  const container = $("#recommend-list");
  if (!items || items.length === 0) {
    if (state.scenario.scope === "carry") {
      const activeProf = getActiveProfile();
      container.innerHTML = `
        <div class="empty-state">
          「${escHtml(activeProf?.name || "本次出門帶的卡")}」目前尚未勾選任何信用卡。<br/>
          <button type="button" class="primary-btn" id="btn-empty-pick-carry" style="margin-top:10px;">選擇本次出門帶的卡</button>
          <button type="button" class="secondary-btn" id="btn-empty-switch-wallet" style="margin-top:10px;margin-left:6px;">先看我擁有的全部卡</button>
        </div>
      `;
      $("#btn-empty-pick-carry")?.addEventListener("click", () => {
        switchTab("wallet");
        setWalletMode("carry");
      });
      $("#btn-empty-switch-wallet")?.addEventListener("click", () => {
        state.scenario.scope = "wallet";
        renderScopeAndProfiles();
        runRecommend();
      });
      return;
    }
    container.innerHTML = `
      <div class="empty-state">
        目前「我擁有的卡」尚未加入任何信用卡。<br/>
        請至「我的卡」從全台 ${state.banks.length} 家銀行挑選卡片，或點上方「全台 ${state.banks.length} 行」直接比較所有卡別！
      </div>
    `;
    return;
  }

  container.innerHTML = items
    .map((item, idx) => {
      const rank = idx + 1;
      const expandKey = item.wallet_id || item.card_id;
      const isExpanded = state.expandedCards.has(expandKey);

      const origDisplay =
        item.original_rewards.length > 0
          ? item.original_rewards.map((r) => `${fmtNum(r.amount)} ${escHtml(r.display_name)}`).join(" + ")
          : "0 元";

      const rateFormulaNote =
        item.original_rewards.length > 0
          ? item.original_rewards
              .map((r) =>
                r.currency_code === "TWD_CASH"
                  ? "現金 1:1"
                  : `1 ${escHtml(r.unit_label)}≈NT$${r.twd_per_unit}`
              )
              .join(" · ")
          : "";

      const feeSub =
        item.overseas_fee_twd > 0
          ? `毛回饋 NT$${fmtNum(item.gross_twd)} − 手續費 NT$${fmtNum(item.overseas_fee_twd)}`
          : item.waives_overseas_fee && state.scenario.region !== "domestic"
            ? `免收 1.5% 海外手續費 · ${rateFormulaNote}`
            : rateFormulaNote;

      const badges = [];
      if (item.in_carry && state.scenario.scope !== "carry") {
        badges.push(`<span class="pill pill-emerald">本次已帶出門</span>`);
      } else if (!item.in_wallet) {
        badges.push(`<span class="pill pill-neutral">尚未持有</span>`);
      }
      if (item.requires_any_registration) {
        badges.push(`<span class="pill pill-amber">需預先登錄</span>`);
      } else {
        badges.push(`<span class="pill pill-emerald">免登錄／已登錄</span>`);
      }
      if (item.has_cap_hit) {
        badges.push(`<span class="pill pill-coral">已觸及上限</span>`);
      }
      if (item.has_expiring_soon) {
        const minDays = Math.min(...item.breakdown.map((b) => b.days_left));
        badges.push(`<span class="pill pill-coral">剩 ${minDays} 天到期</span>`);
      }
      if (item.waives_overseas_fee && state.scenario.region !== "domestic") {
        badges.push(`<span class="pill pill-emerald">免海外 1.5% 費</span>`);
      }

      const firstRegPromo = item.breakdown.find((b) => b.requires_registration && !b.user_registered);
      const topRegUrl = firstRegPromo?.registration_url || item.bank_registration_url;

      const breakdownHtml = item.breakdown
        .map(
          (b) => `
          <div class="breakdown-item">
            <div class="breakdown-top">
              <div class="breakdown-title">${escHtml(b.title)}</div>
              <div class="breakdown-earned">+${fmtNum(b.earned_units)} ${escHtml(b.currency_name)}（≈NT$${fmtNum(b.twd_equivalent)}）</div>
            </div>
            <div class="breakdown-meta">
              規則：${escHtml(b.rate_label)} · 效期至 ${escHtml(b.valid_to)}（剩 ${b.days_left} 天）
              ${b.exclusions ? `<br/>備註：${escHtml(b.exclusions)}` : ""}
            </div>
            ${b.alerts.map((a) => `<div class="breakdown-alert">⚠ ${escHtml(a)}</div>`).join("")}
            ${
              b.requires_registration
                ? `<div class="reg-action-row">
                    <span class="micro-hint">${b.user_registered ? "✓ 已標記完成登錄" : "此活動需先至銀行官網完成登錄"}</span>
                    <a class="reg-cta-btn" href="${escHtml(b.registration_url || item.bank_registration_url)}" target="_blank" rel="noopener">前往官網登錄 ↗</a>
                  </div>`
                : ""
            }
            <div class="source-row">
              <div class="source-row-left">
                <span class="source-kind">${escHtml(b.source_type_label || "官方公告")}</span>
                ${
                  b.source_url
                    ? `<a class="source-link" href="${escHtml(b.source_url)}" target="_blank" rel="noopener">${escHtml(b.source_name)}${b.source_domain ? ` (${escHtml(b.source_domain)})` : ""} ↗</a>`
                    : `<span>${escHtml(b.source_name || "自訂規則")}</span>`
                }
              </div>
              <span class="source-verified">查核 ${escHtml(b.verified_date || "")}</span>
            </div>
          </div>
        `
        )
        .join("");

      const hintsHtml =
        item.conditional_hints && item.conditional_hints.length > 0
          ? `
          <div class="hint-box">
            <strong>可再解鎖的加碼優惠（未達條件）</strong>
            ${item.conditional_hints
              .map(
                (h) => `
                <div style="margin-top:6px;">
                  <div>• ${escHtml(h.title)}（${escHtml(h.rate_label)}）：${escHtml(h.reasons.join("；"))}</div>
                  <div style="margin-top:3px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                    ${h.requires_registration && h.registration_url ? `<a class="reg-cta-btn" href="${escHtml(h.registration_url)}" target="_blank" rel="noopener">前往官網登錄 ↗</a>` : ""}
                    ${h.source_url ? `<a class="source-link" href="${escHtml(h.source_url)}" target="_blank" rel="noopener">來源：${escHtml(h.source_name)} ↗</a>` : ""}
                  </div>
                </div>
              `
              )
              .join("")}
          </div>
        `
          : "";

      const uniqueSources = [];
      const seenSrc = new Set();
      for (const b of item.breakdown) {
        if (b.source_url && !seenSrc.has(b.source_url)) {
          seenSrc.add(b.source_url);
          uniqueSources.push(b);
        }
      }
      const sourcePreviewHtml =
        uniqueSources.length > 0
          ? `
          <div class="rec-source-preview">
            <span>來源：</span>
            ${uniqueSources
              .slice(0, 2)
              .map(
                (s) =>
                  `<a class="source-link" href="${escHtml(s.source_url)}" target="_blank" rel="noopener">${escHtml(s.source_name)} ↗</a>`
              )
              .join("<span>·</span>")}
          </div>
        `
          : "";

      return `
        <article class="rec-card ${rank === 1 ? "rank-1" : ""}">
          ${
            rank === 1
              ? `<div class="rec-top-ribbon">
                  <span>★ 本筆消費最推薦（${escHtml(item.bank_short_name)} · ${escHtml(item.selected_network)} ${escHtml(item.selected_tier)}）</span>
                  <span>實拿等值 NT$${fmtNum(item.net_twd)}</span>
                </div>`
              : ""
          }
          <div class="rec-body">
            <div class="rec-header">
              <div class="rec-card-id">
                <span class="rank-num">${rank}</span>
                <span class="card-swatch" style="background:${escHtml(item.accent_color)}"></span>
                <div style="min-width:0">
                  <h3 class="rec-card-name">
                    <span class="bank-pill" style="background:${escHtml(item.bank_accent_color || item.accent_color)}">${escHtml(item.bank_short_name)}</span>${escHtml(item.card_name)}
                  </h3>
                  <p class="rec-card-sub">
                    <span class="variant-badge">${escHtml(item.selected_network)} · ${escHtml(item.selected_tier)}</span>${escHtml(item.category)}
                  </p>
                </div>
              </div>
              <div class="net-rate-badge">
                <span class="net-rate-pct ${item.net_rate_pct < 0 ? "negative" : ""}">${fmtNum(item.net_rate_pct, 2)}%</span>
                <span class="net-rate-label">實拿淨回饋率</span>
              </div>
            </div>

            <div class="reward-dual-box">
              <div class="orig-currency-block">
                <span class="orig-eyebrow">原始回饋幣別（保留原制）</span>
                <span class="orig-value">${origDisplay}</span>
              </div>
              <div class="twd-equiv-block">
                <span class="orig-eyebrow">換算等值新台幣</span>
                <span class="twd-value ${item.net_twd < 0 ? "negative" : ""}">≈ NT$${fmtNum(item.net_twd)}</span>
                <span class="twd-fee-note">${escHtml(feeSub)}</span>
              </div>
            </div>

            <div class="badge-row">
              ${badges.join("")}
              ${
                item.requires_any_registration && topRegUrl
                  ? `<a class="reg-cta-btn" href="${escHtml(topRegUrl)}" target="_blank" rel="noopener">前往官網登錄 ↗</a>`
                  : ""
              }
            </div>
            ${sourcePreviewHtml}
          </div>

          <button type="button" class="rec-expand-btn" data-toggle-card="${escHtml(expandKey)}">
            <span>${isExpanded ? "收起回饋明細與來源" : `查看回饋明細與來源（${item.breakdown.length} 條規則${item.conditional_hints.length ? ` · ${item.conditional_hints.length} 條可解鎖` : ""}）`}</span>
            <span>${isExpanded ? "▲" : "▼"}</span>
          </button>

          <div class="rec-details ${isExpanded ? "" : "hidden"}">
            ${breakdownHtml || '<div class="breakdown-meta" style="padding-top:8px;">此情境無符合之基礎或加碼回饋規則。</div>'}
            ${hintsHtml}
            <div style="margin-top:9px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <a class="link-subtle" href="${escHtml(item.official_url)}" target="_blank" rel="noopener">卡片官網說明 ↗</a>
              <a class="link-subtle" href="${escHtml(item.bank_registration_url)}" target="_blank" rel="noopener">${escHtml(item.bank_short_name)}活動登錄專區 ↗</a>
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

// ---------- Tab 2: Carry Profiles & 33-Bank Multi-Variant Wallet Catalog ----------

function setWalletMode(mode) {
  state.walletMode = mode;
  $$("#seg-wallet-mode .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("#wallet-view-carry").classList.toggle("hidden", mode !== "carry");
  $("#wallet-view-owned").classList.toggle("hidden", mode !== "owned");
}

function renderCarryProfileView() {
  const activeProf = getActiveProfile();
  const packedSet = new Set(activeProf?.wallet_ids || []);

  $("#carry-banner-title").textContent = activeProf ? `${activeProf.icon || "🎒"} ${activeProf.name}` : "本次出門帶的卡";
  $("#carry-banner-desc").textContent = `您共持有 ${state.walletItems.length} 張卡（含同卡不同卡種／卡等），已勾選 ${packedSet.size} 張放入此卡包。`;
  $("#carry-count-num").textContent = packedSet.size;

  $("#wallet-profile-pills").innerHTML = state.profiles
    .map(
      (p) => `
      <button type="button" class="filter-chip ${activeProf && p.id === activeProf.id ? "active" : ""}" data-select-profile="${escHtml(p.id)}">
        ${escHtml(p.icon || "🎒")} ${escHtml(p.name)} (${p.card_count})
      </button>`
    )
    .join("");

  $("#btn-carry-delete").disabled = state.profiles.length <= 1;

  const listEl = $("#carry-cards-list");
  if (state.walletItems.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        您尚未設定「我擁有的卡」。<br/>
        <button type="button" class="primary-btn" id="btn-go-owned-from-carry" style="margin-top:10px;">前往全台 33 銀行挑選持有卡片</button>
      </div>
    `;
    $("#btn-go-owned-from-carry")?.addEventListener("click", () => setWalletMode("owned"));
    return;
  }

  // Show packed variants first, then unpacked variants (with keyword search filter)
  const bankNameMap = Object.fromEntries(state.banks.map((b) => [b.id, b.name]));
  const carryQ = state.carrySearch.trim().toLowerCase();
  const carryTokens = carryQ ? carryQ.split(/\s+/).filter(Boolean) : [];
  $("#btn-clear-carry-search")?.classList.toggle("hidden", !carryQ);

  const sorted = [...state.walletItems]
    .filter((w) => {
      if (!carryTokens.length) return true;
      const c = w.card;
      const hay = `${bankNameMap[c.bank_id] || ""} ${c.bank_short_name} ${c.name} ${w.selected_network} ${w.selected_tier} ${w.primary_currency_name}`.toLowerCase();
      return carryTokens.every((t) => hay.includes(t));
    })
    .sort(
      (a, b) =>
        Number(packedSet.has(b.wallet_id)) - Number(packedSet.has(a.wallet_id)) ||
        a.card.sort_order - b.card.sort_order ||
        a.selected_network.localeCompare(b.selected_network)
    );

  if (sorted.length === 0) {
    listEl.innerHTML = `<div class="empty-state">您持有的卡片中找不到符合「${escHtml(state.carrySearch.trim())}」的卡片。</div>`;
    return;
  }

  listEl.innerHTML = sorted
    .map((w) => {
      const c = w.card;
      const packed = packedSet.has(w.wallet_id);
      return `
        <div class="wallet-card-item ${packed ? "owned" : ""}">
          <div class="wallet-card-top">
            <div class="wallet-card-info">
              <span class="card-swatch" style="background:${escHtml(c.accent_color)};height:38px;"></span>
              <div style="min-width:0">
                <h3 class="wallet-card-name">
                  <span class="bank-pill" style="background:${escHtml(c.bank_accent_color || c.accent_color)}">${escHtml(c.bank_short_name)}</span>${escHtml(c.name)}
                </h3>
                <p class="wallet-card-summary">
                  <span class="variant-badge">${escHtml(w.selected_network)} · ${escHtml(w.selected_tier)}</span>${escHtml(w.primary_currency_name)}
                </p>
              </div>
            </div>
            <button type="button" class="wallet-toggle-btn ${packed ? "owned" : ""}" data-toggle-carry="${escHtml(w.wallet_id)}">
              ${packed ? "✓ 已帶出門" : "+ 帶這張"}
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderWalletCatalog() {
  const bankMap = Object.fromEntries(state.banks.map((b) => [b.id, b]));
  const bankObj = bankMap[state.walletFilterBank];
  const ownedTotal = state.walletItems.length;
  const ownedInBank = bankObj
    ? state.walletItems.filter((w) => w.card.bank_id === bankObj.id).length
    : ownedTotal;

  $("#wallet-count-num").textContent = ownedInBank;
  if (bankObj) {
    $("#bank-banner-eyebrow").textContent = `${bankObj.short_name}信用卡全覽`;
    $("#bank-banner-title").textContent = `${bankObj.name}（${bankObj.card_count} 張）`;
    $("#bank-banner-desc").textContent = `同一張卡支援加入多張不同卡組織（VISA/JCB/Mastercard）或卡等（如世界卡＋鈦金卡）。`;
    $("#wallet-bank-banner").style.background = bankObj.accent_color;
  } else {
    $("#bank-banner-eyebrow").textContent = "全台 33 家發卡銀行總覽";
    $("#bank-banner-title").textContent = `全台 ${state.banks.length} 家銀行（${state.cards.length} 張卡）`;
    $("#bank-banner-desc").textContent = "可直接輸入關鍵字跨銀行找卡加入，同一張卡也支援加入多張不同卡組織或卡等。";
    $("#wallet-bank-banner").style.background = "var(--jade)";
  }

  const rawQ = state.walletSearch.trim();
  const q = rawQ.toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  $("#btn-clear-card-search")?.classList.toggle("hidden", !rawQ);

  const filtered = state.cards.filter((c) => {
    // When user types a keyword, search across ALL 33 banks automatically so they never get stuck in another bank tab
    if (!tokens.length && state.walletFilterBank !== "all" && c.bank_id !== state.walletFilterBank) return false;
    if (state.walletFilterCat === "owned" && !c.in_wallet) return false;
    if (!tokens.length && state.walletFilterCat !== "all" && state.walletFilterCat !== "owned" && c.category !== state.walletFilterCat) return false;
    if (tokens.length) {
      const fullBankName = bankMap[c.bank_id]?.name || "";
      const hay = `${fullBankName} ${c.bank_short_name} ${c.name} ${c.summary} ${c.category} ${c.primary_currency_name} ${(c.networks || []).join(" ")} ${(c.tiers || []).join(" ")}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const statusEl = $("#card-search-status");
  if (statusEl) {
    if (rawQ) {
      statusEl.classList.remove("hidden");
      statusEl.textContent = `跨全台 ${state.banks.length} 家銀行搜尋「${rawQ}」：共找到 ${filtered.length} 張卡片`;
    } else {
      statusEl.classList.add("hidden");
      statusEl.textContent = "";
    }
  }

  const container = $("#cards-catalog-list");
  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state">找不到符合「${escHtml(rawQ || "此條件")}」的信用卡，請嘗試其他關鍵字（如銀行簡稱、卡名或點數名稱）。</div>`;
    return;
  }

  container.innerHTML = filtered
    .map((c) => {
      const variants = c.wallet_variants || [];
      const owned = variants.length > 0;
      const canAddMore = Boolean(pickNextUnownedCombo(c));

      const variantsHtml = owned
        ? `
          <div class="variants-list">
            ${variants
              .map((v) => {
                const netOpts = c.networks.includes(v.selected_network)
                  ? c.networks
                  : [v.selected_network, ...c.networks];
                const validTiers = getTiersForNetwork(c, v.selected_network);
                const tierOpts = validTiers.includes(v.selected_tier)
                  ? validTiers
                  : [v.selected_tier, ...validTiers];
                return `
                  <div class="variant-row" data-variant-row="${escHtml(v.wallet_id)}" data-card-id="${escHtml(c.id)}">
                    <select data-variant-net="${escHtml(v.wallet_id)}" aria-label="國際組織">
                      ${netOpts.map((n) => `<option value="${escHtml(n)}" ${n === v.selected_network ? "selected" : ""}>${escHtml(n)}</option>`).join("")}
                    </select>
                    <select data-variant-tier="${escHtml(v.wallet_id)}" aria-label="卡片等級">
                      ${tierOpts
                        .map(
                          (t) =>
                            `<option value="${escHtml(t)}" ${t === v.selected_tier ? "selected" : ""}>${escHtml(formatTierOptionLabel(c.id, v.selected_network, t))}</option>`
                        )
                        .join("")}
                      <option value="${CUSTOM_TIER_VALUE}">＋ 自訂卡等（停辦／舊卡）…</option>
                    </select>
                    <button type="button" class="variant-remove-btn" data-remove-variant="${escHtml(v.wallet_id)}">移除</button>
                  </div>
                `;
              })
              .join("")}
            ${
              canAddMore
                ? `<button type="button" class="variant-add-btn" data-add-variant="${escHtml(c.id)}">+ 再加一張不同卡種／卡等（如多卡組織或不同卡等）</button>`
                : ""
            }
          </div>
        `
        : "";

      return `
        <div class="wallet-card-item ${owned ? "owned" : ""}">
          <div class="wallet-card-top">
            <div class="wallet-card-info">
              <span class="card-swatch" style="background:${escHtml(c.accent_color)};height:40px;"></span>
              <div style="min-width:0">
                <h3 class="wallet-card-name">
                  <span class="bank-pill" style="background:${escHtml(c.bank_accent_color || c.accent_color)}">${escHtml(c.bank_short_name)}</span>${escHtml(c.name)}
                </h3>
                <p class="wallet-card-summary">${escHtml(c.summary)}</p>
                <div class="badge-row" style="margin-top:6px;">
                  <span class="pill pill-neutral">${escHtml(c.category)}</span>
                  <span class="pill pill-neutral">回饋：${escHtml(c.primary_currency_name)}</span>
                  <span class="pill pill-emerald">${c.promo_count} 條優惠</span>
                  ${c.registration_promo_count ? `<span class="pill pill-amber">${c.registration_promo_count} 條需登錄</span>` : ""}
                </div>
              </div>
            </div>
            ${
              owned
                ? `<span class="wallet-toggle-btn owned" style="cursor:default;">✓ 持有 ${variants.length} 張</span>`
                : `<button type="button" class="wallet-toggle-btn" data-add-variant="${escHtml(c.id)}">+ 加入</button>`
            }
          </div>
          ${variantsHtml}
        </div>
      `;
    })
    .join("");
}

// ---------- Tab 3: Promos & Official Registration Links ----------

function renderPromosTab() {
  const activeProf = getActiveProfile();
  const carryCardSet = new Set(activeProf?.card_ids || []);

  const filtered = state.promos.filter((p) => {
    if (state.promoFilterBank !== "all" && p.bank_id !== state.promoFilterBank) return false;
    if (state.promoFilter === "wallet") return p.in_wallet;
    if (state.promoFilter === "carry") return carryCardSet.has(p.card_id);
    if (state.promoFilter === "reg") return p.requires_registration;
    if (state.promoFilter === "expiring") return p.status === "expiring_soon" || p.status === "expired";
    return true;
  });

  const list = $("#promos-list");
  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">此篩選條件下目前沒有優惠項目，可切換上方條件或按「↻ 手動更新」。</div>`;
    return;
  }

  list.innerHTML = filtered
    .map((p) => {
      const rateStr =
        p.rate_type === "percent"
          ? `${p.rate_value}% ${p.currency_name}`
          : p.rate_type === "per_twd"
            ? `NT$${p.rate_value}/1${p.unit_label}`
            : `折 ${p.rate_value} ${p.unit_label}`;

      const statusBadge =
        p.status === "expired"
          ? `<span class="pill pill-coral">已過期（${escHtml(p.valid_to)}）</span>`
          : p.status === "expiring_soon"
            ? `<span class="pill pill-coral">倒數 ${p.days_left} 天到期</span>`
            : `<span class="pill pill-neutral">至 ${escHtml(p.valid_to)}</span>`;

      const conds = [];
      if (p.min_spend > 0) conds.push(`滿 NT$${p.min_spend.toLocaleString()}`);
      if (p.cap_original_units != null) conds.push(`上限 ${p.cap_original_units} ${p.unit_label}`);
      if (p.network_restriction) conds.push(`限 ${p.network_restriction}`);
      if (p.tier_restriction) conds.push(`限 ${p.tier_restriction}`);
      if (p.waives_overseas_fee) conds.push("免 1.5% 海外手續費");

      return `
        <article class="promo-item">
          <div class="promo-item-top">
            <div style="min-width:0">
              <span class="bank-pill" style="background:${escHtml(p.bank_accent_color || p.card_accent)}">${escHtml(p.bank_short_name)}</span><span class="promo-card-tag">${escHtml(p.card_name)}</span>
              <h3 class="promo-item-title">${escHtml(p.title)}</h3>
            </div>
            <span class="promo-rate-tag">${escHtml(rateStr)}</span>
          </div>

          <div class="badge-row" style="margin-top:7px;">
            ${statusBadge}
            ${p.requires_registration ? `<span class="pill pill-amber">需預先登錄</span>` : ""}
            ${conds.map((c) => `<span class="pill pill-neutral">${escHtml(c)}</span>`).join("")}
          </div>

          ${p.registration_info ? `<p class="promo-meta-text">登錄條件：${escHtml(p.registration_info)}</p>` : ""}
          ${p.exclusions ? `<p class="promo-meta-text">排除／備註：${escHtml(p.exclusions)}</p>` : ""}

          <div class="source-row">
            <div class="source-row-left">
              <span class="source-kind">${escHtml(p.source_type_label || "官方公告")}</span>
              ${
                p.source_url
                  ? `<a class="source-link" href="${escHtml(p.source_url)}" target="_blank" rel="noopener">${escHtml(p.source_name)}${p.source_domain ? ` (${escHtml(p.source_domain)})` : ""} ↗</a>`
                  : `<span>${escHtml(p.source_name || "自訂規則")}</span>`
              }
            </div>
            <span class="source-verified">查核 ${escHtml(p.verified_date || "")}</span>
          </div>

          <div class="promo-footer">
            ${
              p.requires_registration
                ? `<label class="reg-check-label ${p.user_registered ? "done" : ""}">
                    <input type="checkbox" data-reg-promo="${escHtml(p.id)}" ${p.user_registered ? "checked" : ""} />
                    <span>${p.user_registered ? "✓ 我已完成登錄" : "標記已登錄"}</span>
                  </label>`
                : `<span class="micro-hint">免登錄自動適用</span>`
            }
            <div style="display:flex;gap:8px;align-items:center;">
              ${
                p.requires_registration && p.registration_url
                  ? `<a class="reg-cta-btn" href="${escHtml(p.registration_url)}" target="_blank" rel="noopener">前往官網登錄 ↗</a>`
                  : ""
              }
              ${p.source_type !== "official_seed" ? `<button type="button" class="danger-text-btn" data-del-promo="${escHtml(p.id)}">刪除</button>` : ""}
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

// ---------- Tab 4: Rates & Offline Storage ----------

function renderSettingsTab() {
  $("#rates-list").innerHTML = state.rates
    .map(
      (r) => `
      <div class="rate-row">
        <div class="rate-info">
          <div class="rate-name">${escHtml(r.display_name)}</div>
          <div class="rate-desc">${escHtml(r.description)}（預設 1 ${escHtml(r.unit_label)} = NT$${r.default_twd_per_unit}）</div>
        </div>
        <div class="rate-editor">
          <span>NT$</span>
          <input type="number" class="rate-input" step="0.05" min="0.01" max="50"
            value="${r.twd_per_unit}" data-rate-code="${escHtml(r.currency_code)}"
            ${r.currency_code === "TWD_CASH" ? "disabled" : ""} />
        </div>
      </div>
    `
    )
    .join("");

  if (state.health) {
    const ver = getAppVersionInfo();
    $("#backend-status-box").innerHTML = `
      <div><strong>App 版本：</strong><code>${escHtml(ver.label)}</code></div>
      <div><strong>執行模式：</strong>${state.health.mode === "offline_apk" ? "Android 手機離線獨立引擎" : "FastAPI + SQLite 本地資料庫"}</div>
      <div><strong>資料儲存：</strong><code>${escHtml(state.health.db_path)}</code></div>
      <div><strong>收錄規模：</strong>全台 ${state.health.banks_count} 家發卡銀行 · ${state.health.cards_count} 張卡 · ${state.health.active_promos_count} 條有效優惠</div>
      <div><strong>個人設定：</strong>持有 ${state.health.wallet_count} 張卡（支援同卡多卡種／卡等）· ${state.health.profiles_count} 個出門卡包</div>
    `;
  }

  const logsEl = $("#sync-logs-list");
  if (!state.logs.length) {
    logsEl.innerHTML = `<div class="empty-state">尚無同步紀錄。點選右上角「更新」可隨時核對最新資料。</div>`;
  } else {
    logsEl.innerHTML = state.logs
      .map(
        (l) => `
        <div class="log-item">
          <div class="log-head">
            <span>${escHtml(l.card_name || "全台銀行批次更新")}（${escHtml(l.mode)}）</span>
            <span class="micro-hint">${escHtml(l.created_at.replace("T", " "))}</span>
          </div>
          <div class="log-msg">${escHtml(l.message)}</div>
        </div>
      `
      )
      .join("");
  }
}

function populateParserCardSelect() {
  const sel = $("#parser-card-select");
  const sorted = [...state.cards].sort((a, b) => Number(b.in_wallet) - Number(a.in_wallet) || a.sort_order - b.sort_order);
  sel.innerHTML = sorted
    .map(
      (c) =>
        `<option value="${escHtml(c.id)}">${c.in_wallet ? "★ " : ""}[${escHtml(c.bank_short_name)}] ${escHtml(c.name)}</option>`
    )
    .join("");
}

// ---------- Actions ----------

function switchTab(tab) {
  $$(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
  $("#app-main").scrollTo({ top: 0, behavior: "instant" });
}

function applyPreset(presetKey) {
  const p = PRESETS[presetKey];
  if (!p) return;
  state.activePreset = presetKey;
  Object.assign(state.scenario, p);
  syncScenarioInputsFromState();
  scheduleRecommend(true);
}

function syncScenarioInputsFromState() {
  const s = state.scenario;
  $("#input-amount").value = s.amount_twd;
  $("#input-merchant").value = s.merchant_query;
  $("#btn-clear-merchant").classList.toggle("hidden", !s.merchant_query);

  $$("#chips-presets .preset-chip").forEach((b) => b.classList.toggle("active", b.dataset.preset === state.activePreset));
  $$("#quick-amounts .mini-chip").forEach((b) => b.classList.toggle("active", Number(b.dataset.amt) === Number(s.amount_twd)));
  $$("#seg-channel .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.value === s.channel));
  $$("#seg-region .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.value === s.region));
  $$("#chips-payment .filter-chip").forEach((b) => b.classList.toggle("active", b.dataset.value === s.payment_method));
  $$("#chips-category .filter-chip").forEach((b) => b.classList.toggle("active", b.dataset.value === s.merchant_category));
  $("#chk-include-reg").checked = s.include_registration_promos;
  $("#chk-overseas-fee").checked = s.deduct_overseas_fee;
  updateAdvancedSummary();
}

async function runBulkSync(target, remoteBundleUrl = "", triggerBtn = null) {
  const allSyncBtns = $$(".sync-action-btn");
  allSyncBtns.forEach((b) => {
    b.classList.toggle("active", b === triggerBtn);
    b.disabled = true;
  });
  const resultBox = $("#sync-result-box");
  resultBox.classList.remove("hidden");
  resultBox.innerHTML = `<div>⏳ 正在更新最新信用卡與優惠資料，請稍候…</div>`;
  try {
    const res = await api("/api/sync/all", {
      method: "POST",
      body: JSON.stringify({ target, remote_bundle_url: remoteBundleUrl }),
    });
    resultBox.innerHTML = `<div><strong>${res.status === "success" ? "✓ 更新成功" : "ℹ 離線資料庫已核對"}</strong></div><div>${escHtml(res.message)}</div>`;
    showToast(res.status === "success" ? "已完成最新優惠更新！" : "已核對本地 33 家銀行資料庫", 3200);
    await refreshAll();
  } catch (err) {
    resultBox.innerHTML = `<div style="color:var(--coral);">更新失敗：${escHtml(err.message)}</div>`;
  } finally {
    allSyncBtns.forEach((b) => {
      b.disabled = false;
    });
  }
}

function bindEvents() {
  // Bottom Tab Nav
  $$(".nav-btn").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));

  // Header & Tab 3 Sync Modal
  const openSyncModal = () => {
    $$(".sync-action-btn").forEach((b) => b.classList.remove("active"));
    $("#sync-result-box").classList.add("hidden");
    $("#sync-modal").classList.remove("hidden");
  };
  const closeSyncModal = () => $("#sync-modal").classList.add("hidden");
  $("#btn-header-sync").addEventListener("click", openSyncModal);
  $("#btn-promo-sync").addEventListener("click", openSyncModal);
  $("#btn-close-sync").addEventListener("click", closeSyncModal);
  $("#sync-modal").addEventListener("click", (e) => {
    if (e.target.id === "sync-modal") closeSyncModal();
  });
  $("#btn-sync-wallet").addEventListener("click", (e) => runBulkSync("wallet", "", e.currentTarget));
  $("#btn-sync-all").addEventListener("click", (e) => runBulkSync("all", "", e.currentTarget));
  $("#btn-sync-remote-url").addEventListener("click", (e) => {
    const url = $("#input-remote-bundle-url").value.trim();
    if (!url) return showToast("請先輸入遠端 catalog_bundle.json 網址");
    runBulkSync("all", url, e.currentTarget);
  });
  $("#btn-sync-jump-parser").addEventListener("click", () => {
    closeSyncModal();
    $("#parser-modal").classList.remove("hidden");
  });

  // Tab 1: Scope Switcher & Quick Carry Profile Selector
  $("#seg-scope").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    state.scenario.scope = btn.dataset.scope;
    renderScopeAndProfiles();
    scheduleRecommend(true);
  });

  $("#carry-profile-pills").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-quick-profile]");
    if (!btn) return;
    const pid = btn.dataset.quickProfile;
    state.scenario.profile_id = pid;
    await api(`/api/profiles/${pid}`, { method: "PUT", body: JSON.stringify({ is_active: true }) });
    await refreshAll();
  });

  $("#btn-jump-carry-edit").addEventListener("click", () => {
    switchTab("wallet");
    setWalletMode("carry");
  });

  // Tab 1: 1-Tap Checkout Presets
  $("#chips-presets").addEventListener("click", (e) => {
    const btn = e.target.closest(".preset-chip");
    if (!btn) return;
    applyPreset(btn.dataset.preset);
  });

  // Tab 1: Amount & Quick Chips
  $("#input-amount").addEventListener("input", (e) => {
    const val = Math.max(1, Number(e.target.value) || 1);
    state.scenario.amount_twd = val;
    $$("#quick-amounts .mini-chip").forEach((c) => c.classList.toggle("active", Number(c.dataset.amt) === val));
    scheduleRecommend();
  });

  $("#quick-amounts").addEventListener("click", (e) => {
    const btn = e.target.closest(".mini-chip");
    if (!btn) return;
    state.scenario.amount_twd = Number(btn.dataset.amt);
    $("#input-amount").value = state.scenario.amount_twd;
    $$("#quick-amounts .mini-chip").forEach((c) => c.classList.toggle("active", c === btn));
    scheduleRecommend(true);
  });

  // Tab 1: Channel & Region
  $("#seg-channel").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    state.activePreset = null;
    state.scenario.channel = btn.dataset.value;
    syncScenarioInputsFromState();
    scheduleRecommend(true);
  });

  $("#seg-region").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    state.activePreset = null;
    state.scenario.region = btn.dataset.value;
    syncScenarioInputsFromState();
    scheduleRecommend(true);
  });

  // Tab 1: Merchant Input
  $("#input-merchant").addEventListener("input", (e) => {
    state.activePreset = null;
    state.scenario.merchant_query = e.target.value;
    $("#btn-clear-merchant").classList.toggle("hidden", !e.target.value);
    scheduleRecommend();
  });

  $("#btn-clear-merchant").addEventListener("click", () => {
    state.activePreset = null;
    state.scenario.merchant_query = "";
    $("#input-merchant").value = "";
    $("#btn-clear-merchant").classList.add("hidden");
    scheduleRecommend(true);
  });

  // Tab 1: Collapsible Advanced Accordion
  $("#btn-toggle-advanced").addEventListener("click", () => {
    state.advancedOpen = !state.advancedOpen;
    updateAdvancedSummary();
  });

  $("#chips-payment").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.activePreset = null;
    state.scenario.payment_method = btn.dataset.value;
    syncScenarioInputsFromState();
    scheduleRecommend(true);
  });

  $("#chips-category").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.activePreset = null;
    state.scenario.merchant_category = btn.dataset.value;
    syncScenarioInputsFromState();
    scheduleRecommend(true);
  });

  $("#chips-merchants").addEventListener("click", (e) => {
    const btn = e.target.closest(".tag-chip");
    if (!btn) return;
    state.activePreset = null;
    state.scenario.merchant_query = btn.dataset.merchant;
    if (btn.dataset.cat) state.scenario.merchant_category = btn.dataset.cat;
    if (btn.dataset.channel) state.scenario.channel = btn.dataset.channel;
    if (btn.dataset.pm) state.scenario.payment_method = btn.dataset.pm;
    syncScenarioInputsFromState();
    scheduleRecommend(true);
  });

  $("#chk-include-reg").addEventListener("change", (e) => {
    state.scenario.include_registration_promos = e.target.checked;
    scheduleRecommend(true);
  });

  $("#chk-overseas-fee").addEventListener("change", (e) => {
    state.scenario.deduct_overseas_fee = e.target.checked;
    scheduleRecommend(true);
  });

  $("#btn-reset-scenario").addEventListener("click", () => {
    state.activePreset = null;
    Object.assign(state.scenario, {
      channel: "physical",
      region: "domestic",
      amount_twd: 1500,
      payment_method: "physical_card",
      merchant_category: "general",
      merchant_query: "",
      include_registration_promos: true,
      deduct_overseas_fee: true,
    });
    syncScenarioInputsFromState();
    scheduleRecommend(true);
  });

  // Tab 1: Expand Recommendation Breakdown
  $("#recommend-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-toggle-card]");
    if (!btn) return;
    const key = btn.dataset.toggleCard;
    if (state.expandedCards.has(key)) state.expandedCards.delete(key);
    else state.expandedCards.add(key);
    runRecommend();
  });

  // Tab 2: Mode Switch (Carry vs Owned)
  $("#seg-wallet-mode").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn) return;
    setWalletMode(btn.dataset.mode);
  });

  // Tab 2A: Carry Profile Actions
  $("#wallet-profile-pills").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-select-profile]");
    if (!btn) return;
    const pid = btn.dataset.selectProfile;
    state.scenario.profile_id = pid;
    await api(`/api/profiles/${pid}`, { method: "PUT", body: JSON.stringify({ is_active: true }) });
    await refreshAll();
  });

  $("#btn-new-profile").addEventListener("click", async () => {
    const name = window.prompt("輸入新出門卡包名稱（例如：週末聚餐卡包、歐洲旅遊）", "週末出門卡包");
    if (!name || !name.trim()) return;
    const res = await api("/api/profiles", {
      method: "POST",
      body: JSON.stringify({ name: name.trim(), icon: "💼", wallet_ids: [], set_active: true }),
    });
    state.scenario.profile_id = res.id;
    showToast(`已建立並切換至「${name.trim()}」`);
    await refreshAll();
  });

  $("#btn-carry-select-all").addEventListener("click", async () => {
    const prof = getActiveProfile();
    if (!prof) return;
    const allOwnedWids = state.walletItems.map((w) => w.wallet_id);
    await api(`/api/profiles/${prof.id}`, {
      method: "PUT",
      body: JSON.stringify({ wallet_ids: allOwnedWids }),
    });
    showToast(`已將全部 ${allOwnedWids.length} 張持有卡放入「${prof.name}」`);
    await refreshAll();
  });

  $("#btn-carry-clear").addEventListener("click", async () => {
    const prof = getActiveProfile();
    if (!prof) return;
    await api(`/api/profiles/${prof.id}`, {
      method: "PUT",
      body: JSON.stringify({ wallet_ids: [] }),
    });
    showToast(`已清空「${prof.name}」`);
    await refreshAll();
  });

  $("#btn-carry-rename").addEventListener("click", async () => {
    const prof = getActiveProfile();
    if (!prof) return;
    const newName = window.prompt("修改卡包名稱", prof.name);
    if (!newName || !newName.trim()) return;
    await api(`/api/profiles/${prof.id}`, {
      method: "PUT",
      body: JSON.stringify({ name: newName.trim() }),
    });
    showToast(`已更名為「${newName.trim()}」`);
    await refreshAll();
  });

  $("#btn-carry-delete").addEventListener("click", async () => {
    const prof = getActiveProfile();
    if (!prof || state.profiles.length <= 1) return;
    if (!window.confirm(`確定要刪除出門卡包「${prof.name}」嗎？`)) return;
    await api(`/api/profiles/${prof.id}`, { method: "DELETE" });
    state.scenario.profile_id = null;
    showToast(`已刪除「${prof.name}」`);
    await refreshAll();
  });

  $("#carry-cards-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-toggle-carry]");
    if (!btn) return;
    const prof = getActiveProfile();
    if (!prof) return;
    const wid = btn.dataset.toggleCarry;
    const res = await api(`/api/profiles/${prof.id}/toggle-card`, {
      method: "POST",
      body: JSON.stringify({ wallet_id: wid }),
    });
    showToast(res.included ? `已放入「${prof.name}」` : `已從「${prof.name}」移除`);
    await refreshAll();
  });

  $("#input-carry-search").addEventListener("input", (e) => {
    state.carrySearch = e.target.value;
    renderCarryProfileView();
  });

  $("#btn-clear-carry-search").addEventListener("click", () => {
    state.carrySearch = "";
    $("#input-carry-search").value = "";
    renderCarryProfileView();
    $("#input-carry-search").focus();
  });

  // Tab 2B: Owned Cards (All 33 Banks + Multi-Variant Support)
  $("#select-wallet-bank").addEventListener("change", (e) => {
    state.walletFilterBank = e.target.value;
    if (state.walletSearch) {
      state.walletSearch = "";
      $("#input-card-search").value = "";
    }
    renderBankControls();
    renderWalletCatalog();
  });

  $("#chips-wallet-bank").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.walletFilterBank = btn.dataset.bank;
    if (state.walletSearch) {
      state.walletSearch = "";
      $("#input-card-search").value = "";
    }
    renderBankControls();
    renderWalletCatalog();
  });

  $("#input-card-search").addEventListener("input", (e) => {
    state.walletSearch = e.target.value;
    renderWalletCatalog();
  });

  $("#btn-clear-card-search").addEventListener("click", () => {
    state.walletSearch = "";
    $("#input-card-search").value = "";
    renderWalletCatalog();
    $("#input-card-search").focus();
  });

  $("#chips-wallet-cat").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.walletFilterCat = btn.dataset.cat;
    $$("#chips-wallet-cat .filter-chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderWalletCatalog();
  });

  $("#cards-catalog-list").addEventListener("click", async (e) => {
    const addBtn = e.target.closest("[data-add-variant]");
    if (addBtn) {
      const cid = addBtn.dataset.addVariant;
      const card = state.cards.find((c) => c.id === cid);
      if (!card) return;
      const nextCombo = pickNextUnownedCombo(card);
      if (!nextCombo) {
        showToast("此卡所有卡種與卡等組合皆已加入");
        return;
      }
      try {
        await api("/api/wallet", {
          method: "POST",
          body: JSON.stringify({
            card_id: cid,
            selected_network: nextCombo.network,
            selected_tier: nextCombo.tier,
          }),
        });
        showToast(`已加入：${card.name}（${nextCombo.network} · ${nextCombo.tier}）`);
        await refreshAll();
      } catch (err) {
        showToast(err.message, 3200);
      }
      return;
    }

    const remBtn = e.target.closest("[data-remove-variant]");
    if (remBtn) {
      const wid = remBtn.dataset.removeVariant;
      await api(`/api/wallet/${encodeURIComponent(wid)}`, { method: "DELETE" });
      showToast("已移除該張卡片");
      await refreshAll();
    }
  });

  $("#cards-catalog-list").addEventListener("change", async (e) => {
    const netSel = e.target.closest("[data-variant-net]");
    const tierSel = e.target.closest("[data-variant-tier]");
    if (!netSel && !tierSel) return;
    const row = e.target.closest("[data-variant-row]");
    if (!row) return;
    const oldWid = row.dataset.variantRow;
    const cid = row.dataset.cardId;
    const newNet = row.querySelector("[data-variant-net]").value;
    let newTier = row.querySelector("[data-variant-tier]").value;
    const card = state.cards.find((c) => c.id === cid);

    if (tierSel && newTier === CUSTOM_TIER_VALUE) {
      const customName = window.prompt(
        `請輸入「${card?.name || cid}（${newNet}）」卡面上的實際卡等名稱（例如：世界卡、商務御璽卡、鼎極世界卡）`,
        ""
      );
      const cleaned = String(customName || "")
        .trim()
        .replaceAll("/", "-")
        .replaceAll("::", "-");
      if (!cleaned) {
        renderWalletCatalog();
        return;
      }
      newTier = cleaned;
    }

    if (netSel && card) {
      const otherOwned = new Set(
        (card.wallet_variants || [])
          .filter((v) => v.wallet_id !== oldWid)
          .map((v) => `${v.selected_network}::${v.selected_tier}`)
      );
      newTier = pickMatchingTierForNetwork(card, newNet, newTier, otherOwned);
    }

    try {
      await api("/api/wallet", {
        method: "POST",
        body: JSON.stringify({
          card_id: cid,
          old_wallet_id: oldWid,
          selected_network: newNet,
          selected_tier: newTier,
        }),
      });
      showToast(`已更新：${card?.name || cid}（${newNet} · ${newTier}）`);
      await refreshAll();
    } catch (err) {
      showToast(err.message, 3400);
      renderWalletCatalog();
    }
  });

  // Tab 3: Promos Filters & Registration Toggle
  $("#chips-promo-filter").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-chip");
    if (!btn) return;
    state.promoFilter = btn.dataset.filter;
    $$("#chips-promo-filter .filter-chip").forEach((c) => c.classList.toggle("active", c === btn));
    renderPromosTab();
  });

  $("#select-promo-bank").addEventListener("change", (e) => {
    state.promoFilterBank = e.target.value;
    renderPromosTab();
  });

  $("#promos-list").addEventListener("change", async (e) => {
    const chk = e.target.closest("[data-reg-promo]");
    if (!chk) return;
    await api(`/api/promos/${chk.dataset.regPromo}`, {
      method: "PATCH",
      body: JSON.stringify({ user_registered: chk.checked }),
    });
    showToast(chk.checked ? "✓ 已標記完成登錄" : "已取消登錄標記");
    await refreshAll();
  });

  $("#promos-list").addEventListener("click", async (e) => {
    const delBtn = e.target.closest("[data-del-promo]");
    if (!delBtn) return;
    await api(`/api/promos/${delBtn.dataset.delPromo}`, { method: "DELETE" });
    showToast("已刪除自訂優惠規則");
    await refreshAll();
  });

  // Tab 4: Rates & Backup
  $("#rates-list").addEventListener("change", async (e) => {
    const inp = e.target.closest("[data-rate-code]");
    if (!inp) return;
    const val = Number(inp.value);
    if (!val || val <= 0) return;
    await api(`/api/currency-rates/${inp.dataset.rateCode}`, {
      method: "PUT",
      body: JSON.stringify({ twd_per_unit: val }),
    });
    showToast("已儲存點數換算價值並重新排序");
    await refreshAll();
  });

  $("#btn-reset-rates").addEventListener("click", async () => {
    await api("/api/currency-rates/reset", { method: "POST" });
    showToast("已重設所有點數換算匯率");
    await refreshAll();
  });

  $("#btn-export-backup").addEventListener("click", async () => {
    const data = await api("/api/backup/export");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `cardwise-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("已匯出離線 JSON 備份");
  });

  $("#input-import-backup").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      await api("/api/backup/import", { method: "POST", body: JSON.stringify(payload) });
      showToast("已成功還原離線備份！");
      await refreshAll();
    } catch (err) {
      showToast(`匯入失敗：${err.message}`, 3600);
    }
    e.target.value = "";
  });

  // Smart Promo Parser Modal
  const openParser = () => {
    state.lastParsedPreview = null;
    $("#btn-save-parsed").disabled = true;
    $("#parser-preview-box").classList.add("hidden");
    $("#parser-modal").classList.remove("hidden");
  };
  const closeParser = () => $("#parser-modal").classList.add("hidden");

  $("#btn-open-parser").addEventListener("click", openParser);
  $("#btn-close-parser").addEventListener("click", closeParser);
  $("#parser-modal").addEventListener("click", (e) => {
    if (e.target.id === "parser-modal") closeParser();
  });

  $("#btn-sample-1").addEventListener("click", () => {
    $("#parser-text-input").value =
      "2027/1/1~2027/3/31 持卡於日本、韓國實體商店刷卡單筆滿 3,000 元，加碼回饋 6% 回饋，每月上限 600 點，每週二限量 5,000 名需至銀行官網登錄。";
  });

  $("#btn-sample-2").addEventListener("click", () => {
    $("#parser-text-input").value =
      "2027/1/1~2027/6/30 國內網購 momo、蝦皮、PChome 單筆滿 2,000 元享 5% 加碼回饋，每月上限 500 元，需於月底前完成官網登錄。";
  });

  $("#btn-run-preview").addEventListener("click", async () => {
    const card_id = $("#parser-card-select").value;
    const url = $("#parser-url-input").value.trim();
    const raw_text = $("#parser-text-input").value.trim();
    if (!raw_text && !url) return showToast("請貼上優惠條文或網址");

    const box = $("#parser-preview-box");
    box.classList.remove("hidden");
    box.innerHTML = `<div>⏳ 正在解析條文…</div>`;
    try {
      const res = await api("/api/parse-promo", {
        method: "POST",
        body: JSON.stringify({ card_id, url, raw_text, save_to_db: false }),
      });
      state.lastParsedPreview = { card_id, url, raw_text, rules: res.rules };
      $("#btn-save-parsed").disabled = !res.rules || res.rules.length === 0;
      box.innerHTML = `
        <div><strong>${escHtml(res.message)}</strong></div>
        ${(res.rules || [])
          .map(
            (r) => `
          <div class="parsed-rule-card">
            <div><strong>${escHtml(r.title)}</strong></div>
            <div class="micro-hint">回饋：${r.rate_value}${r.rate_type === "percent" ? "%" : ""} ${escHtml(r.reward_currency)} · 效期：${escHtml(r.valid_from)} ~ ${escHtml(r.valid_to)} · ${r.requires_registration ? "需登錄" : "免登錄"}</div>
          </div>`
          )
          .join("")}
      `;
    } catch (err) {
      box.innerHTML = `<div style="color:var(--coral);">解析失敗：${escHtml(err.message)}</div>`;
    }
  });

  $("#btn-save-parsed").addEventListener("click", async () => {
    if (!state.lastParsedPreview) return;
    await api("/api/parse-promo", {
      method: "POST",
      body: JSON.stringify({
        card_id: state.lastParsedPreview.card_id,
        url: state.lastParsedPreview.url,
        raw_text: state.lastParsedPreview.raw_text,
        save_to_db: true,
      }),
    });
    closeParser();
    showToast("已將解析出的新優惠寫入離線資料庫！");
    await refreshAll();
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  await refreshAll();
});
