import json
from datetime import date, datetime
from typing import Any
from urllib.parse import urlparse


DOMAIN_LABELS = {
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
}

SOURCE_TYPE_LABELS = {
    "official_seed": "官方公告收錄",
    "live_scrape": "官網即時抓取",
    "ai_parsed": "AI 條文解析",
    "text_parser": "條文規則解析",
    "manual": "手動新增",
}


def build_source_info(
    source_url: str, source_type: str = "official_seed", last_synced_at: str = ""
) -> dict[str, str]:
    url = (source_url or "").strip()
    domain = urlparse(url).netloc.lower() if url else ""
    if domain in DOMAIN_LABELS:
        name = DOMAIN_LABELS[domain]
    elif domain:
        name = domain
    else:
        name = "自訂／未附網址"

    type_label = SOURCE_TYPE_LABELS.get(source_type or "official_seed", "官方公告收錄")
    synced_date = (last_synced_at or "")[:10] or date.today().isoformat()
    return {
        "source_url": url,
        "source_domain": domain,
        "source_name": name,
        "source_type": source_type or "official_seed",
        "source_type_label": type_label,
        "verified_date": synced_date,
    }


def parse_date(date_str: str) -> date:
    return datetime.strptime(date_str, "%Y-%m-%d").date()


def evaluate_promo_status(valid_from: str, valid_to: str, ref_date: date) -> tuple[str, int]:
    """Return (status, days_remaining). status in {'upcoming', 'active', 'expiring_soon', 'expired'}."""
    start = parse_date(valid_from)
    end = parse_date(valid_to)
    days_left = (end - ref_date).days
    if ref_date < start:
        return "upcoming", days_left
    if ref_date > end:
        return "expired", days_left
    if days_left <= 14:
        return "expiring_soon", days_left
    return "active", days_left


def _region_matches(promo_region: str, req_region: str) -> bool:
    if promo_region == "all":
        return True
    if promo_region == req_region:
        return True
    # japan_korea is a subset of overseas
    if promo_region == "overseas" and req_region == "japan_korea":
        return True
    return False


def _channel_matches(promo_channel: str, req_channel: str) -> bool:
    return promo_channel == "all" or promo_channel == req_channel


def _payment_matches(promo_payments: list[str], req_payment: str) -> bool:
    if "all" in promo_payments:
        return True
    return req_payment in promo_payments


def _merchant_matches(
    promo_categories: list[str],
    promo_keywords: list[str],
    req_category: str,
    req_merchant_query: str,
) -> tuple[bool, bool]:
    """Returns (matched, is_keyword_specific_match)."""
    q = (req_merchant_query or "").strip().lower()
    if promo_keywords:
        if q:
            for kw in promo_keywords:
                if kw.lower() in q or q in kw.lower():
                    return True, True
        # Keyword-restricted promos (e.g., Starbucks, SOGO, 101, Sushiro) should only fire
        # if merchant keyword matched OR if user selected a very specific matching category
        # when no conflicting merchant query is entered.
        if not q and req_category in ("gas", "delivery", "telecom") and req_category in promo_categories:
            return True, False
        return False, False

    if "all" in promo_categories:
        return True, False
    return req_category in promo_categories, False


def _calc_promo_units(promo: dict[str, Any], amount_twd: float) -> tuple[float, bool, float | None]:
    """
    Returns (earned_units, hit_cap, optimal_spend_ceiling_twd).
    """
    rate_type = promo["rate_type"]
    rate_value = float(promo["rate_value"])
    cap = promo["cap_original_units"]

    if rate_type == "percent":
        raw_units = amount_twd * (rate_value / 100.0)
        ceiling = (cap / (rate_value / 100.0)) if (cap is not None and rate_value > 0) else None
    elif rate_type == "per_twd":
        raw_units = amount_twd / rate_value if rate_value > 0 else 0.0
        ceiling = (cap * rate_value) if (cap is not None and rate_value > 0) else None
    elif rate_type == "fixed_discount":
        raw_units = rate_value
        ceiling = None
    else:
        raw_units = 0.0
        ceiling = None

    hit_cap = False
    earned = raw_units
    if cap is not None and raw_units > cap:
        earned = float(cap)
        hit_cap = True

    return round(earned, 2), hit_cap, round(ceiling, 0) if ceiling is not None else None


def format_rate_label(promo: dict[str, Any], currency_info: dict[str, Any]) -> str:
    rt = promo["rate_type"]
    rv = float(promo["rate_value"])
    unit = currency_info["unit_label"]
    cname = currency_info["display_name"]
    if rt == "percent":
        rv_str = f"{rv:g}"
        return f"{rv_str}% {cname}"
    if rt == "per_twd":
        rv_str = f"{rv:g}"
        return f"每 NT${rv_str} = 1 {unit}{cname}"
    if rt == "fixed_discount":
        return f"現折 {rv:g} {unit}"
    return f"{rv:g}"


def recommend_cards(
    cards: list[dict[str, Any]],
    wallet_map: dict[str, dict[str, Any]] | list[dict[str, Any]],
    promos_by_card: dict[str, list[dict[str, Any]]],
    currency_rates: dict[str, dict[str, Any]],
    scenario: dict[str, Any],
) -> dict[str, Any]:
    channel = scenario.get("channel", "physical")
    region = scenario.get("region", "domestic")
    amount_twd = max(1.0, float(scenario.get("amount_twd", 1000)))
    payment_method = scenario.get("payment_method", "physical_card")
    merchant_category = scenario.get("merchant_category", "general")
    merchant_query = (scenario.get("merchant_query") or "").strip()
    include_registration = bool(scenario.get("include_registration_promos", True))
    deduct_overseas_fee = bool(scenario.get("deduct_overseas_fee", True))
    only_my_wallet = bool(scenario.get("only_my_wallet", True))
    scope = scenario.get("scope")  # "carry" | "wallet" | "all"
    carry_wallet_ids = set(scenario.get("carry_wallet_ids") or scenario.get("carry_card_ids") or [])
    ref_date_str = scenario.get("reference_date")
    ref_date = parse_date(ref_date_str) if ref_date_str else date.today()

    # Normalize wallet items grouped by card_id (supports multi-variant per card!)
    wallet_items = list(wallet_map.values()) if isinstance(wallet_map, dict) else list(wallet_map or [])
    variants_by_card: dict[str, list[dict[str, Any]]] = {}
    for w in wallet_items:
        variants_by_card.setdefault(w["card_id"], []).append(w)

    is_overseas = region in ("overseas", "japan_korea")
    results = []

    for card in cards:
        cid = card["id"]
        owned_variants = variants_by_card.get(cid, [])

        if scope == "carry":
            eval_targets = [
                w for w in owned_variants
                if (w.get("wallet_id") in carry_wallet_ids or w["card_id"] in carry_wallet_ids)
            ]
        elif scope == "wallet" or (scope is None and only_my_wallet):
            eval_targets = list(owned_variants)
        else:
            eval_targets = list(owned_variants) if owned_variants else [None]

        for wallet_item in eval_targets:
            in_wallet = wallet_item is not None
            wid = wallet_item["wallet_id"] if wallet_item else cid
            in_carry = (
                (wallet_item is not None and (wallet_item.get("wallet_id") in carry_wallet_ids or cid in carry_wallet_ids))
            )
            user_network = wallet_item["selected_network"] if wallet_item else card["networks"][0]
            user_tier = wallet_item["selected_tier"] if wallet_item else card["tiers"][0]
            wallet_notes = wallet_item.get("notes", "") if wallet_item else ""
            bank_reg_url = card.get("bank_registration_url") or card["official_url"]

            card_promos = promos_by_card.get(cid, [])

            base_candidates = []
            override_candidates = []
            additive_candidates = []
            conditional_hints = []
            expired_warnings = []

            for p in card_promos:
                if not p["is_active"]:
                    continue

                status, days_left = evaluate_promo_status(p["valid_from"], p["valid_to"], ref_date)
                p_payments = p["payment_methods"]
                p_categories = p["merchant_categories"]
                p_keywords = p["merchant_keywords"]

                chan_ok = _channel_matches(p["channel"], channel)
                reg_ok = _region_matches(p["region"], region)
                merch_ok, _ = _merchant_matches(p_categories, p_keywords, merchant_category, merchant_query)

                if status == "expired":
                    if chan_ok and reg_ok and merch_ok and p["promo_type"] != "base":
                        expired_warnings.append(
                            f"「{p['title']}」已於 {p['valid_to']} 到期，建議更新最新公告"
                        )
                    continue
                if status == "upcoming":
                    continue

                if not (chan_ok and reg_ok and merch_ok):
                    continue

                blockers = []
                if p["network_restriction"] and p["network_restriction"] != user_network:
                    blockers.append(f"限 {p['network_restriction']} 卡別（此卡為 {user_network}）")
                if p.get("tier_restriction") and p["tier_restriction"] not in user_tier:
                    blockers.append(f"限 {p['tier_restriction']} 等級（此卡為 {user_tier}）")
                if not _payment_matches(p_payments, payment_method):
                    pm_labels = {
                        "physical_card": "實體刷卡",
                        "apple_google_pay": "Apple/Google Pay",
                        "line_pay": "LINE Pay",
                        "icash_pay": "icash Pay",
                        "jko_pay": "街口支付",
                        "taishin_pay": "台新 Pay",
                        "pi_wallet": "Pi 拍錢包",
                        "cpc_pay": "中油 Pay",
                        "hami_pay": "Hami Pay",
                        "other_wallet": "指定行動支付",
                    }
                    need_pm = " / ".join(pm_labels.get(m, m) for m in p_payments)
                    blockers.append(f"需改用「{need_pm}」付款")
                if p["min_spend"] and amount_twd < p["min_spend"]:
                    diff = int(p["min_spend"] - amount_twd)
                    blockers.append(f"單筆需滿 NT${p['min_spend']:,}（尚差 NT${diff:,}）")
                if p["requires_registration"] and not include_registration and not p["user_registered"]:
                    blockers.append(f"需預先登錄（{p['registration_info'] or '請至官網登錄'}）")

                if blockers:
                    cinfo = currency_rates.get(p["reward_currency"], {"display_name": p["reward_currency"], "unit_label": "點", "twd_per_unit": 1.0})
                    sinfo = build_source_info(p.get("source_url", ""), p.get("source_type", "official_seed"), p.get("last_synced_at", ""))
                    conditional_hints.append(
                        {
                            "promo_id": p["id"],
                            "title": p["title"],
                            "rate_label": format_rate_label(p, cinfo),
                            "reasons": blockers,
                            "valid_to": p["valid_to"],
                            "requires_registration": bool(p["requires_registration"]),
                            "registration_url": p.get("registration_url") or bank_reg_url,
                            **sinfo,
                        }
                    )
                    continue

                # Eligible promo!
                earned_units, hit_cap, ceiling = _calc_promo_units(p, amount_twd)
                cinfo = currency_rates.get(
                    p["reward_currency"],
                    {"display_name": p["reward_currency"], "unit_label": "點", "twd_per_unit": 1.0},
                )
                twd_value = round(earned_units * float(cinfo["twd_per_unit"]), 2)

                evaluated = {
                    "promo": p,
                    "status": status,
                    "days_left": days_left,
                    "earned_units": earned_units,
                    "hit_cap": hit_cap,
                    "ceiling_twd": ceiling,
                    "twd_value": twd_value,
                    "currency_info": cinfo,
                }

                sm = p.get("stacking_mode", "additive")
                if sm == "base":
                    base_candidates.append(evaluated)
                elif sm == "override_base":
                    override_candidates.append(evaluated)
                else:
                    additive_candidates.append(evaluated)

            # Pick best primary (either highest override_base or base)
            applied_items = []
            best_base = max(base_candidates, key=lambda x: x["twd_value"], default=None)
            best_override = max(override_candidates, key=lambda x: x["twd_value"], default=None)

            if best_override and (not best_base or best_override["twd_value"] >= best_base["twd_value"]):
                applied_items.append(best_override)
            elif best_base:
                applied_items.append(best_base)

            # Stack all matching additive campaigns/bonuses
            for item in additive_candidates:
                applied_items.append(item)

            # Aggregate original currencies and total TWD equivalent
            original_rewards_map: dict[str, dict[str, Any]] = {}
            gross_twd = 0.0
            waives_overseas_fee = False
            breakdown = []
            warnings = list(expired_warnings)

            for item in applied_items:
                p = item["promo"]
                cinfo = item["currency_info"]
                ccode = p["reward_currency"]
                if p.get("waives_overseas_fee"):
                    waives_overseas_fee = True

                if ccode not in original_rewards_map:
                    original_rewards_map[ccode] = {
                        "currency_code": ccode,
                        "display_name": cinfo["display_name"],
                        "unit_label": cinfo["unit_label"],
                        "twd_per_unit": float(cinfo["twd_per_unit"]),
                        "amount": 0.0,
                        "twd_equivalent": 0.0,
                    }
                original_rewards_map[ccode]["amount"] = round(
                    original_rewards_map[ccode]["amount"] + item["earned_units"], 2
                )
                original_rewards_map[ccode]["twd_equivalent"] = round(
                    original_rewards_map[ccode]["twd_equivalent"] + item["twd_value"], 2
                )
                gross_twd += item["twd_value"]

                item_alerts = []
                if p["requires_registration"]:
                    if p["user_registered"]:
                        item_alerts.append("已標記完成登錄")
                    else:
                        msg = f"需預先登錄：{p['registration_info']}" if p["registration_info"] else "需預先登錄活動"
                        item_alerts.append(msg)
                        warnings.append(msg)
                if item["hit_cap"]:
                    cap_msg = f"已達{('每筆' if p['cap_period']=='per_tx' else '每季' if p['cap_period']=='quarterly' else '每月')}回饋上限 {p['cap_original_units']:g} {cinfo['unit_label']}"
                    if item["ceiling_twd"]:
                        cap_msg += f"（最佳刷卡上限約 NT${int(item['ceiling_twd']):,}）"
                    item_alerts.append(cap_msg)
                    warnings.append(cap_msg)
                if item["status"] == "expiring_soon":
                    exp_msg = f"活動倒數 {item['days_left']} 天到期（至 {p['valid_to']}）"
                    item_alerts.append(exp_msg)
                    warnings.append(exp_msg)

                sinfo = build_source_info(
                    p.get("source_url", ""),
                    p.get("source_type", "official_seed"),
                    p.get("last_synced_at", ""),
                )
                breakdown.append(
                    {
                        "promo_id": p["id"],
                        "title": p["title"],
                        "promo_type": p["promo_type"],
                        "rate_label": format_rate_label(p, cinfo),
                        "earned_units": item["earned_units"],
                        "currency_code": ccode,
                        "currency_name": cinfo["display_name"],
                        "unit_label": cinfo["unit_label"],
                        "twd_per_unit": float(cinfo["twd_per_unit"]),
                        "twd_equivalent": item["twd_value"],
                        "requires_registration": bool(p["requires_registration"]),
                        "user_registered": bool(p["user_registered"]),
                        "registration_info": p["registration_info"],
                        "registration_url": p.get("registration_url") or bank_reg_url,
                        "valid_to": p["valid_to"],
                        "days_left": item["days_left"],
                        "status": item["status"],
                        "hit_cap": item["hit_cap"],
                        "ceiling_twd": item["ceiling_twd"],
                        "exclusions": p["exclusions"],
                        "alerts": item_alerts,
                        **sinfo,
                    }
                )

            overseas_fee_twd = 0.0
            if is_overseas and deduct_overseas_fee and not waives_overseas_fee:
                overseas_fee_twd = round(amount_twd * 0.015, 2)

            net_twd = round(gross_twd - overseas_fee_twd, 2)
            gross_rate_pct = round((gross_twd / amount_twd) * 100.0, 2)
            net_rate_pct = round((net_twd / amount_twd) * 100.0, 2)

            seen_w = set()
            unique_warnings = []
            for w in warnings:
                if w not in seen_w:
                    seen_w.add(w)
                    unique_warnings.append(w)

            results.append(
                {
                    "wallet_id": wid,
                    "card_id": cid,
                    "bank_id": card["bank_id"],
                    "bank_short_name": card.get("bank_short_name", card["bank_id"]),
                    "bank_accent_color": card.get("bank_accent_color", card["accent_color"]),
                    "bank_registration_url": bank_reg_url,
                    "card_name": card["name"],
                    "category": card["category"],
                    "accent_color": card["accent_color"],
                    "in_wallet": in_wallet,
                    "in_carry": in_carry,
                    "selected_network": user_network,
                    "selected_tier": user_tier,
                    "wallet_notes": wallet_notes,
                    "primary_currency": card["primary_currency"],
                    "original_rewards": list(original_rewards_map.values()),
                    "gross_twd": round(gross_twd, 2),
                    "gross_rate_pct": gross_rate_pct,
                    "overseas_fee_twd": overseas_fee_twd,
                    "waives_overseas_fee": waives_overseas_fee,
                    "net_twd": net_twd,
                    "net_rate_pct": net_rate_pct,
                    "requires_any_registration": any(b["requires_registration"] and not b["user_registered"] for b in breakdown),
                    "has_expiring_soon": any(b["status"] == "expiring_soon" for b in breakdown),
                    "has_cap_hit": any(b["hit_cap"] for b in breakdown),
                    "breakdown": breakdown,
                    "warnings": unique_warnings,
                    "conditional_hints": conditional_hints[:3],
                    "official_url": card["official_url"],
                }
            )

    # Sort by net_twd descending, tie-break by no registration required, then card_id
    results.sort(
        key=lambda r: (
            r["net_twd"],
            0 if r["requires_any_registration"] else 1,
            r["gross_twd"],
        ),
        reverse=True,
    )

    return {
        "reference_date": ref_date.isoformat(),
        "scenario": {
            "channel": channel,
            "region": region,
            "amount_twd": amount_twd,
            "payment_method": payment_method,
            "merchant_category": merchant_category,
            "merchant_query": merchant_query,
            "include_registration_promos": include_registration,
            "deduct_overseas_fee": deduct_overseas_fee,
            "only_my_wallet": only_my_wallet,
        },
        "total_compared": len(results),
        "recommendations": results,
    }
