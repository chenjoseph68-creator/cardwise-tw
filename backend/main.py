import json
import os
import time
import urllib.error
import urllib.request
from datetime import date, datetime
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from database import DB_PATH, get_conn, init_db, make_wallet_id, seed_if_empty
from engine import build_source_info, evaluate_promo_status, recommend_cards
from scraper import (
    fetch_url_text,
    parse_promo_text_deterministic,
    parse_promo_text_with_gemini,
)

init_db()
seed_if_empty()

app = FastAPI(title="CardWise TW — 台灣全銀行信用卡優惠分析引擎", version="2.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

FRONTEND_DIR = Path(__file__).parent.parent / "frontend"


def _row_to_card(row) -> dict[str, Any]:
    d = dict(row)
    d["networks"] = json.loads(d["networks"])
    d["tiers"] = json.loads(d["tiers"])
    return d


def _row_to_promo(row, ref_date: Optional[date] = None) -> dict[str, Any]:
    d = dict(row)
    d["payment_methods"] = json.loads(d["payment_methods"])
    d["merchant_categories"] = json.loads(d["merchant_categories"])
    d["merchant_keywords"] = json.loads(d["merchant_keywords"])
    d["requires_registration"] = bool(d["requires_registration"])
    d["user_registered"] = bool(d["user_registered"])
    d["waives_overseas_fee"] = bool(d["waives_overseas_fee"])
    d["is_active"] = bool(d["is_active"])
    status, days_left = evaluate_promo_status(
        d["valid_from"], d["valid_to"], ref_date or date.today()
    )
    d["status"] = status
    d["days_left"] = days_left
    return d


def _load_all_context():
    with get_conn() as conn:
        bank_rows = conn.execute("SELECT * FROM banks").fetchall()
        banks_map = {r["id"]: dict(r) for r in bank_rows}

        cards = []
        for r in conn.execute("SELECT * FROM cards ORDER BY sort_order ASC, name ASC").fetchall():
            c = _row_to_card(r)
            b = banks_map.get(c["bank_id"], {})
            c["bank_short_name"] = b.get("short_name", c["bank_id"])
            c["bank_accent_color"] = b.get("accent_color", c["accent_color"])
            c["bank_registration_url"] = b.get("registration_url") or b.get("official_url") or c["official_url"]
            cards.append(c)

        wallet_rows = conn.execute("SELECT * FROM user_wallet ORDER BY added_at ASC, wallet_id ASC").fetchall()
        wallet_items = [dict(r) for r in wallet_rows]

        rate_rows = conn.execute("SELECT * FROM currency_rates").fetchall()
        rates_map = {r["currency_code"]: dict(r) for r in rate_rows}

        promo_rows = conn.execute("SELECT * FROM promos ORDER BY card_id, promo_type, id").fetchall()
        promos_by_card: dict[str, list[dict[str, Any]]] = {}
        for r in promo_rows:
            p = _row_to_promo(r)
            promos_by_card.setdefault(p["card_id"], []).append(p)

    return cards, wallet_items, promos_by_card, rates_map


def _load_profiles(conn) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM carry_profiles ORDER BY is_active DESC, created_at ASC, id ASC"
    ).fetchall()
    mapping_rows = conn.execute(
        """
        SELECT cpc.profile_id, cpc.wallet_id, uw.card_id
        FROM carry_profile_cards cpc
        JOIN user_wallet uw ON uw.wallet_id = cpc.wallet_id
        """
    ).fetchall()
    wids_by_profile: dict[str, list[str]] = {}
    cids_by_profile: dict[str, set[str]] = {}
    for mr in mapping_rows:
        wids_by_profile.setdefault(mr["profile_id"], []).append(mr["wallet_id"])
        cids_by_profile.setdefault(mr["profile_id"], set()).add(mr["card_id"])

    out = []
    for r in rows:
        d = dict(r)
        d["is_active"] = bool(d["is_active"])
        wids = wids_by_profile.get(d["id"], [])
        d["wallet_ids"] = wids
        d["card_ids"] = list(cids_by_profile.get(d["id"], set()))
        d["card_count"] = len(wids)
        out.append(d)
    return out


# ---------- Pydantic Models ----------

class WalletUpsert(BaseModel):
    card_id: str
    selected_network: str
    selected_tier: str
    old_wallet_id: Optional[str] = None
    monthly_spent_twd: int = 0
    notes: str = ""


class ProfileCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=40)
    icon: str = "🎒"
    wallet_ids: list[str] = []
    card_ids: list[str] = []
    set_active: bool = True


class ProfileUpdate(BaseModel):
    name: Optional[str] = Field(None, min_length=1, max_length=40)
    icon: Optional[str] = None
    is_active: Optional[bool] = None
    wallet_ids: Optional[list[str]] = None
    card_ids: Optional[list[str]] = None


class ProfileToggleCard(BaseModel):
    wallet_id: Optional[str] = None
    card_id: Optional[str] = None


class CurrencyRateUpdate(BaseModel):
    twd_per_unit: float = Field(..., gt=0, le=100)


class RecommendRequest(BaseModel):
    channel: str = "physical"  # physical | online
    region: str = "domestic"  # domestic | overseas | japan_korea
    amount_twd: float = Field(1500, gt=0)
    payment_method: str = "physical_card"
    merchant_category: str = "general"
    merchant_query: str = ""
    include_registration_promos: bool = True
    deduct_overseas_fee: bool = True
    only_my_wallet: bool = True
    scope: Optional[str] = None  # carry | wallet | all
    profile_id: Optional[str] = None
    bank_id: Optional[str] = None
    reference_date: Optional[str] = None


class PromoCreate(BaseModel):
    card_id: str
    title: str
    promo_type: str = "campaign"
    stacking_mode: str = "additive"
    rate_type: str = "percent"
    rate_value: float
    reward_currency: str
    channel: str = "all"
    region: str = "all"
    payment_methods: list[str] = ["all"]
    merchant_categories: list[str] = ["all"]
    merchant_keywords: list[str] = []
    requires_registration: bool = False
    registration_info: str = ""
    registration_url: str = ""
    user_registered: bool = False
    min_spend: int = 0
    cap_original_units: Optional[float] = None
    cap_period: str = "unlimited"
    waives_overseas_fee: bool = False
    network_restriction: Optional[str] = None
    exclusions: str = ""
    valid_from: str
    valid_to: str
    source_url: str = ""
    source_type: str = "manual"


class PromoPatch(BaseModel):
    user_registered: Optional[bool] = None
    is_active: Optional[bool] = None
    title: Optional[str] = None
    valid_to: Optional[str] = None


class ParsePromoRequest(BaseModel):
    card_id: str
    url: str = ""
    raw_text: str = ""
    save_to_db: bool = False


class BulkSyncRequest(BaseModel):
    target: str = "wallet"  # wallet | bank | all
    bank_id: Optional[str] = None
    remote_bundle_url: str = ""


# ---------- API Routes ----------

@app.get("/api/health")
def health():
    with get_conn() as conn:
        banks_cnt = conn.execute("SELECT COUNT(*) FROM banks").fetchone()[0]
        cards_cnt = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
        wallet_cnt = conn.execute("SELECT COUNT(*) FROM user_wallet").fetchone()[0]
        promos_cnt = conn.execute("SELECT COUNT(*) FROM promos WHERE is_active = 1").fetchone()[0]
        profiles_cnt = conn.execute("SELECT COUNT(*) FROM carry_profiles").fetchone()[0]
        last_sync = conn.execute("SELECT created_at FROM sync_logs ORDER BY id DESC LIMIT 1").fetchone()
    return {
        "status": "ok",
        "app_version": "2.2.0",
        "mode": "server_sqlite",
        "db_path": str(DB_PATH),
        "banks_count": banks_cnt,
        "cards_count": cards_cnt,
        "wallet_count": wallet_cnt,
        "profiles_count": profiles_cnt,
        "active_promos_count": promos_cnt,
        "last_synced_at": last_sync["created_at"] if last_sync else "",
        "gemini_ai_configured": bool(os.environ.get("GEMINI_API_KEY", "").strip()),
        "server_date": date.today().isoformat(),
    }


@app.get("/api/banks")
def list_banks():
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT b.*,
                (SELECT COUNT(*) FROM cards c WHERE c.bank_id = b.id) AS card_count,
                (SELECT COUNT(*) FROM user_wallet w JOIN cards c ON c.id = w.card_id WHERE c.bank_id = b.id) AS owned_count
            FROM banks b
            ORDER BY owned_count DESC, card_count DESC, b.id ASC
            """
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/cards")
def list_cards(bank_id: Optional[str] = Query(None)):
    cards, wallet_items, promos_by_card, rates_map = _load_all_context()
    variants_by_card: dict[str, list[dict[str, Any]]] = {}
    for w in wallet_items:
        variants_by_card.setdefault(w["card_id"], []).append(w)

    out = []
    for c in cards:
        if bank_id and bank_id != "all" and c["bank_id"] != bank_id:
            continue
        variants = variants_by_card.get(c["id"], [])
        p_list = [p for p in promos_by_card.get(c["id"], []) if p["is_active"]]
        expiring_cnt = sum(1 for p in p_list if p["status"] == "expiring_soon")
        reg_cnt = sum(1 for p in p_list if p["requires_registration"])
        cinfo = rates_map.get(c["primary_currency"], {"display_name": c["primary_currency"], "unit_label": "點", "twd_per_unit": 1.0})
        out.append(
            {
                **c,
                "primary_currency_name": cinfo["display_name"],
                "primary_currency_rate": cinfo["twd_per_unit"],
                "in_wallet": len(variants) > 0,
                "wallet_count": len(variants),
                "wallet_variants": variants,
                "wallet": variants[0] if variants else None,
                "promo_count": len(p_list),
                "expiring_promo_count": expiring_cnt,
                "registration_promo_count": reg_cnt,
            }
        )
    return out


@app.get("/api/wallet")
def get_wallet():
    cards, wallet_items, _, rates_map = _load_all_context()
    card_map = {c["id"]: c for c in cards}
    items = []
    for w in wallet_items:
        cid = w["card_id"]
        if cid in card_map:
            c = card_map[cid]
            cinfo = rates_map.get(c["primary_currency"], {"display_name": c["primary_currency"]})
            items.append(
                {
                    **w,
                    "card": c,
                    "primary_currency_name": cinfo["display_name"],
                }
            )
    items.sort(key=lambda x: (x["card"]["sort_order"], x["selected_network"], x["selected_tier"]))
    return items


@app.post("/api/wallet")
def upsert_wallet(payload: WalletUpsert):
    now = datetime.now().isoformat(timespec="seconds")
    new_wid = make_wallet_id(payload.card_id, payload.selected_network, payload.selected_tier)
    with get_conn() as conn:
        exists = conn.execute("SELECT id FROM cards WHERE id = ?", (payload.card_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="找不到指定信用卡")

        old_wid = payload.old_wallet_id
        if old_wid and old_wid != new_wid:
            # Check if target combination already exists
            dup = conn.execute("SELECT 1 FROM user_wallet WHERE wallet_id = ?", (new_wid,)).fetchone()
            if dup:
                raise HTTPException(
                    status_code=409,
                    detail=f"您已持有「{payload.selected_network} · {payload.selected_tier}」，請選擇其他卡種或卡等",
                )
            # Preserve carry profile membership when renaming/updating a variant
            profile_ids = [
                r[0]
                for r in conn.execute(
                    "SELECT profile_id FROM carry_profile_cards WHERE wallet_id = ?", (old_wid,)
                ).fetchall()
            ]
            old_row = conn.execute("SELECT added_at FROM user_wallet WHERE wallet_id = ?", (old_wid,)).fetchone()
            added_at = old_row["added_at"] if old_row else now
            conn.execute(
                """
                INSERT INTO user_wallet (wallet_id, card_id, selected_network, selected_tier, is_active, monthly_spent_twd, notes, added_at)
                VALUES (?, ?, ?, ?, 1, ?, ?, ?)
                """,
                (
                    new_wid,
                    payload.card_id,
                    payload.selected_network,
                    payload.selected_tier,
                    payload.monthly_spent_twd,
                    payload.notes,
                    added_at,
                ),
            )
            for pid in profile_ids:
                conn.execute(
                    "INSERT OR IGNORE INTO carry_profile_cards (profile_id, wallet_id) VALUES (?, ?)",
                    (pid, new_wid),
                )
            conn.execute("DELETE FROM user_wallet WHERE wallet_id = ?", (old_wid,))
        else:
            conn.execute(
                """
                INSERT INTO user_wallet (wallet_id, card_id, selected_network, selected_tier, is_active, monthly_spent_twd, notes, added_at)
                VALUES (?, ?, ?, ?, 1, ?, ?, ?)
                ON CONFLICT(wallet_id) DO UPDATE SET
                    monthly_spent_twd = excluded.monthly_spent_twd,
                    notes = excluded.notes
                """,
                (
                    new_wid,
                    payload.card_id,
                    payload.selected_network,
                    payload.selected_tier,
                    payload.monthly_spent_twd,
                    payload.notes,
                    now,
                ),
            )
    return {"ok": True, "wallet_id": new_wid, "card_id": payload.card_id}


@app.delete("/api/wallet/{wallet_id:path}")
def delete_wallet_card(wallet_id: str):
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM user_wallet WHERE wallet_id = ?", (wallet_id,))
        if cur.rowcount == 0:
            # Fallback if caller passed bare card_id
            conn.execute("DELETE FROM user_wallet WHERE card_id = ?", (wallet_id,))
    return {"ok": True, "wallet_id": wallet_id}


# ---------- Carry Profiles (出門帶的卡) ----------

@app.get("/api/profiles")
def list_profiles():
    with get_conn() as conn:
        return _load_profiles(conn)


@app.post("/api/profiles")
def create_profile(payload: ProfileCreate):
    now = datetime.now().isoformat(timespec="seconds")
    pid = f"profile_{int(time.time() * 1000)}"
    with get_conn() as conn:
        if payload.set_active:
            conn.execute("UPDATE carry_profiles SET is_active = 0")
        conn.execute(
            "INSERT INTO carry_profiles (id, name, icon, is_active, created_at) VALUES (?, ?, ?, ?, ?)",
            (pid, payload.name.strip(), payload.icon or "🎒", 1 if payload.set_active else 0, now),
        )
        owned_wids = {r[0] for r in conn.execute("SELECT wallet_id FROM user_wallet").fetchall()}
        targets = payload.wallet_ids or payload.card_ids
        for wid in targets:
            if wid in owned_wids:
                conn.execute(
                    "INSERT OR IGNORE INTO carry_profile_cards (profile_id, wallet_id) VALUES (?, ?)",
                    (pid, wid),
                )
        profiles = _load_profiles(conn)
    return {"ok": True, "id": pid, "profiles": profiles}


@app.put("/api/profiles/{profile_id}")
def update_profile(profile_id: str, payload: ProfileUpdate):
    with get_conn() as conn:
        exists = conn.execute("SELECT id FROM carry_profiles WHERE id = ?", (profile_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="找不到指定的出門卡包")
        if payload.name is not None:
            conn.execute("UPDATE carry_profiles SET name = ? WHERE id = ?", (payload.name.strip(), profile_id))
        if payload.icon is not None:
            conn.execute("UPDATE carry_profiles SET icon = ? WHERE id = ?", (payload.icon, profile_id))
        if payload.is_active is True:
            conn.execute("UPDATE carry_profiles SET is_active = 0")
            conn.execute("UPDATE carry_profiles SET is_active = 1 WHERE id = ?", (profile_id,))
        target_ids = payload.wallet_ids if payload.wallet_ids is not None else payload.card_ids
        if target_ids is not None:
            owned_wids = {r[0] for r in conn.execute("SELECT wallet_id FROM user_wallet").fetchall()}
            conn.execute("DELETE FROM carry_profile_cards WHERE profile_id = ?", (profile_id,))
            for wid in target_ids:
                if wid in owned_wids:
                    conn.execute(
                        "INSERT OR IGNORE INTO carry_profile_cards (profile_id, wallet_id) VALUES (?, ?)",
                        (profile_id, wid),
                    )
        profiles = _load_profiles(conn)
    return {"ok": True, "profiles": profiles}


@app.post("/api/profiles/{profile_id}/toggle-card")
def toggle_profile_card(profile_id: str, payload: ProfileToggleCard):
    with get_conn() as conn:
        exists = conn.execute("SELECT id FROM carry_profiles WHERE id = ?", (profile_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="找不到指定的出門卡包")
        wid = payload.wallet_id
        if not wid and payload.card_id:
            row = conn.execute("SELECT wallet_id FROM user_wallet WHERE card_id = ? LIMIT 1", (payload.card_id,)).fetchone()
            wid = row["wallet_id"] if row else None
        if not wid:
            raise HTTPException(status_code=400, detail="請先將此卡加入「我擁有的卡」後，再放入出門卡包")
        in_wallet = conn.execute("SELECT 1 FROM user_wallet WHERE wallet_id = ?", (wid,)).fetchone()
        if not in_wallet:
            raise HTTPException(status_code=400, detail="請先將此卡加入「我擁有的卡」後，再放入出門卡包")
        cur = conn.execute(
            "SELECT 1 FROM carry_profile_cards WHERE profile_id = ? AND wallet_id = ?",
            (profile_id, wid),
        ).fetchone()
        if cur:
            conn.execute(
                "DELETE FROM carry_profile_cards WHERE profile_id = ? AND wallet_id = ?",
                (profile_id, wid),
            )
            included = False
        else:
            conn.execute(
                "INSERT INTO carry_profile_cards (profile_id, wallet_id) VALUES (?, ?)",
                (profile_id, wid),
            )
            included = True
        profiles = _load_profiles(conn)
    return {"ok": True, "included": included, "profiles": profiles}


@app.delete("/api/profiles/{profile_id}")
def delete_profile(profile_id: str):
    with get_conn() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM carry_profiles").fetchone()[0]
        if cnt <= 1:
            raise HTTPException(status_code=400, detail="至少需保留一個出門卡包設定")
        row = conn.execute("SELECT is_active FROM carry_profiles WHERE id = ?", (profile_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="找不到指定的出門卡包")
        was_active = bool(row["is_active"])
        conn.execute("DELETE FROM carry_profiles WHERE id = ?", (profile_id,))
        if was_active:
            first = conn.execute("SELECT id FROM carry_profiles ORDER BY created_at ASC LIMIT 1").fetchone()
            if first:
                conn.execute("UPDATE carry_profiles SET is_active = 1 WHERE id = ?", (first["id"],))
        profiles = _load_profiles(conn)
    return {"ok": True, "profiles": profiles}


# ---------- Currency Rates ----------

@app.get("/api/currency-rates")
def list_currency_rates():
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM currency_rates ORDER BY twd_per_unit DESC, currency_code ASC").fetchall()
    return [dict(r) for r in rows]


@app.put("/api/currency-rates/{currency_code}")
def update_currency_rate(currency_code: str, payload: CurrencyRateUpdate):
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE currency_rates SET twd_per_unit = ? WHERE currency_code = ?",
            (round(payload.twd_per_unit, 4), currency_code),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="找不到此回饋幣別")
    return {"ok": True, "currency_code": currency_code, "twd_per_unit": round(payload.twd_per_unit, 4)}


@app.post("/api/currency-rates/reset")
def reset_currency_rates():
    with get_conn() as conn:
        conn.execute("UPDATE currency_rates SET twd_per_unit = default_twd_per_unit")
    return {"ok": True}


# ---------- Promos ----------

@app.get("/api/promos")
def list_promos(
    card_id: Optional[str] = Query(None),
    bank_id: Optional[str] = Query(None),
    wallet_only: bool = Query(False),
):
    cards, wallet_items, promos_by_card, rates_map = _load_all_context()
    owned_card_ids = {w["card_id"] for w in wallet_items}
    card_map = {c["id"]: c for c in cards}
    out = []
    for cid, plist in promos_by_card.items():
        if card_id and cid != card_id:
            continue
        if wallet_only and cid not in owned_card_ids:
            continue
        card = card_map.get(cid)
        if bank_id and bank_id != "all" and card and card["bank_id"] != bank_id:
            continue
        bank_reg_url = card["bank_registration_url"] if card else ""
        for p in plist:
            cinfo = rates_map.get(
                p["reward_currency"],
                {"display_name": p["reward_currency"], "unit_label": "點", "twd_per_unit": 1.0},
            )
            sinfo = build_source_info(
                p.get("source_url", ""),
                p.get("source_type", "official_seed"),
                p.get("last_synced_at", ""),
            )
            reg_url = p.get("registration_url") or bank_reg_url or (card["official_url"] if card else "")
            out.append(
                {
                    **p,
                    **sinfo,
                    "registration_url": reg_url,
                    "bank_id": card["bank_id"] if card else "",
                    "bank_short_name": card["bank_short_name"] if card else "",
                    "bank_accent_color": card["bank_accent_color"] if card else "#007A70",
                    "card_name": card["name"] if card else cid,
                    "card_accent": card["accent_color"] if card else "#007A70",
                    "in_wallet": cid in owned_card_ids,
                    "currency_name": cinfo["display_name"],
                    "unit_label": cinfo["unit_label"],
                    "twd_per_unit": cinfo["twd_per_unit"],
                }
            )
    out.sort(key=lambda x: (x["days_left"], not x["requires_registration"], x["card_name"]))
    return out


def _insert_promo_record(conn, promo: dict[str, Any]):
    now = datetime.now().isoformat(timespec="seconds")
    conn.execute(
        """
        INSERT OR REPLACE INTO promos (
            id, card_id, title, promo_type, stacking_mode, rate_type, rate_value,
            reward_currency, channel, region, payment_methods, merchant_categories,
            merchant_keywords, requires_registration, registration_info, registration_url,
            user_registered, min_spend, cap_original_units, cap_period, waives_overseas_fee,
            network_restriction, tier_restriction, exclusions, valid_from, valid_to,
            source_url, source_type, last_synced_at, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        """,
        (
            promo["id"],
            promo["card_id"],
            promo["title"],
            promo["promo_type"],
            promo.get("stacking_mode", "additive"),
            promo["rate_type"],
            float(promo["rate_value"]),
            promo["reward_currency"],
            promo.get("channel", "all"),
            promo.get("region", "all"),
            json.dumps(promo.get("payment_methods", ["all"]), ensure_ascii=False),
            json.dumps(promo.get("merchant_categories", ["all"]), ensure_ascii=False),
            json.dumps(promo.get("merchant_keywords", []), ensure_ascii=False),
            1 if promo.get("requires_registration") else 0,
            promo.get("registration_info", ""),
            promo.get("registration_url", ""),
            1 if promo.get("user_registered") else 0,
            int(promo.get("min_spend", 0) or 0),
            promo.get("cap_original_units"),
            promo.get("cap_period", "unlimited"),
            1 if promo.get("waives_overseas_fee") else 0,
            promo.get("network_restriction"),
            promo.get("tier_restriction"),
            promo.get("exclusions", ""),
            promo["valid_from"],
            promo["valid_to"],
            promo.get("source_url", ""),
            promo.get("source_type", "manual"),
            now,
        ),
    )


@app.post("/api/promos")
def create_promo(payload: PromoCreate):
    data = payload.model_dump()
    data["id"] = f"manual_{payload.card_id}_{int(time.time() * 1000)}"
    with get_conn() as conn:
        _insert_promo_record(conn, data)
    return {"ok": True, "id": data["id"]}


@app.patch("/api/promos/{promo_id}")
def patch_promo(promo_id: str, payload: PromoPatch):
    updates = []
    values = []
    if payload.user_registered is not None:
        updates.append("user_registered = ?")
        values.append(1 if payload.user_registered else 0)
    if payload.is_active is not None:
        updates.append("is_active = ?")
        values.append(1 if payload.is_active else 0)
    if payload.title is not None:
        updates.append("title = ?")
        values.append(payload.title)
    if payload.valid_to is not None:
        updates.append("valid_to = ?")
        values.append(payload.valid_to)
    if not updates:
        return {"ok": True}
    values.append(promo_id)
    with get_conn() as conn:
        cur = conn.execute(f"UPDATE promos SET {', '.join(updates)} WHERE id = ?", values)
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="找不到此優惠規則")
    return {"ok": True, "promo_id": promo_id}


@app.delete("/api/promos/{promo_id}")
def delete_promo(promo_id: str):
    with get_conn() as conn:
        conn.execute("DELETE FROM promos WHERE id = ?", (promo_id,))
    return {"ok": True}


# ---------- Recommendation ----------

@app.post("/api/recommend")
def recommend(payload: RecommendRequest):
    cards, wallet_items, promos_by_card, rates_map = _load_all_context()
    if payload.bank_id and payload.bank_id != "all":
        cards = [c for c in cards if c["bank_id"] == payload.bank_id]

    scenario = payload.model_dump()
    active_profile = None
    with get_conn() as conn:
        profiles = _load_profiles(conn)
        if payload.profile_id:
            active_profile = next((p for p in profiles if p["id"] == payload.profile_id), None)
        if active_profile is None:
            active_profile = next((p for p in profiles if p["is_active"]), profiles[0] if profiles else None)

    carry_wids = active_profile["wallet_ids"] if active_profile else []
    scenario["carry_wallet_ids"] = carry_wids

    res = recommend_cards(
        cards=cards,
        wallet_map=wallet_items,
        promos_by_card=promos_by_card,
        currency_rates=rates_map,
        scenario=scenario,
    )
    res["active_profile"] = active_profile
    return res


# ---------- Manual Update & Live Sync ----------

def _merge_catalog_bundle(conn, bundle: dict[str, Any]) -> dict[str, int]:
    """Merge an external catalog_bundle.json safely without wiping user_wallet / carry_profiles / user_registered."""
    now = datetime.now().isoformat(timespec="seconds")
    counts = {"banks": 0, "cards": 0, "promos": 0}
    for b in bundle.get("banks", []):
        conn.execute(
            """
            INSERT INTO banks (id, name, short_name, official_url, registration_url, accent_color)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                short_name = excluded.short_name,
                official_url = excluded.official_url,
                registration_url = excluded.registration_url,
                accent_color = excluded.accent_color
            """,
            (
                b["id"],
                b["name"],
                b["short_name"],
                b["official_url"],
                b.get("registration_url") or b["official_url"],
                b.get("accent_color", "#097267"),
            ),
        )
        counts["banks"] += 1

    for r in bundle.get("currency_rates", []):
        conn.execute(
            """
            INSERT OR IGNORE INTO currency_rates
            (currency_code, display_name, unit_label, twd_per_unit, default_twd_per_unit, description)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                r["currency_code"],
                r["display_name"],
                r["unit_label"],
                float(r["twd_per_unit"]),
                float(r.get("default_twd_per_unit", r["twd_per_unit"])),
                r.get("description", ""),
            ),
        )

    for c in bundle.get("cards", []):
        networks = c["networks"] if isinstance(c["networks"], str) else json.dumps(c["networks"], ensure_ascii=False)
        tiers = c["tiers"] if isinstance(c["tiers"], str) else json.dumps(c["tiers"], ensure_ascii=False)
        conn.execute(
            """
            INSERT INTO cards
            (id, bank_id, name, category, networks, tiers, primary_currency, annual_fee_note, official_url, accent_color, summary, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                networks = excluded.networks,
                tiers = excluded.tiers,
                primary_currency = excluded.primary_currency,
                annual_fee_note = excluded.annual_fee_note,
                official_url = excluded.official_url,
                accent_color = excluded.accent_color,
                summary = excluded.summary,
                sort_order = excluded.sort_order
            """,
            (
                c["id"],
                c["bank_id"],
                c["name"],
                c["category"],
                networks,
                tiers,
                c["primary_currency"],
                c.get("annual_fee_note", ""),
                c.get("official_url", ""),
                c.get("accent_color", "#097267"),
                c.get("summary", ""),
                int(c.get("sort_order", 100)),
            ),
        )
        counts["cards"] += 1

    existing_reg = {
        r["id"]: r["user_registered"]
        for r in conn.execute("SELECT id, user_registered FROM promos").fetchall()
    }
    for p in bundle.get("promos", []):
        p_copy = dict(p)
        if p_copy["id"] in existing_reg:
            p_copy["user_registered"] = bool(existing_reg[p_copy["id"]])
        p_copy["last_synced_at"] = now
        _insert_promo_record(conn, p_copy)
        counts["promos"] += 1

    return counts


@app.post("/api/sync/all")
def sync_all_catalog(payload: BulkSyncRequest):
    """
    Manual refresh endpoint:
    1) If remote_bundle_url is given, fetch JSON bundle and merge latest banks/cards/promos.
    2) Otherwise re-sync built-in 2026 catalog + attempt live official URL checks for target cards.
    """
    now = datetime.now().isoformat(timespec="seconds")

    # Mode A: Remote JSON catalog OTA update
    remote_url = (payload.remote_bundle_url or "").strip()
    if remote_url:
        try:
            req = urllib.request.Request(
                remote_url,
                headers={"User-Agent": "CardWise-TW/2.0", "Accept": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=12) as resp:
                raw = resp.read().decode("utf-8")
            bundle = json.loads(raw)
            if not isinstance(bundle, dict) or "cards" not in bundle:
                raise ValueError("遠端檔案格式不符（缺少 cards 欄位）")
            with get_conn() as conn:
                counts = _merge_catalog_bundle(conn, bundle)
                msg = f"已從遠端優惠庫更新 {counts['banks']} 家銀行、{counts['cards']} 張卡、{counts['promos']} 條優惠規則"
                conn.execute(
                    """
                    INSERT INTO sync_logs (card_id, status, mode, url_fetched, rules_extracted, message, created_at)
                    VALUES (NULL, 'success', 'remote_bundle', ?, ?, ?, ?)
                    """,
                    (remote_url, counts["promos"], msg, now),
                )
            return {"ok": True, "status": "success", "mode": "remote_bundle", "counts": counts, "message": msg}
        except Exception as exc:
            err_msg = f"遠端優惠庫連線失敗（{exc}）；目前保留本地離線資料庫。"
            with get_conn() as conn:
                conn.execute(
                    """
                    INSERT INTO sync_logs (card_id, status, mode, url_fetched, rules_extracted, message, created_at)
                    VALUES (NULL, 'fallback', 'remote_bundle', ?, 0, ?, ?)
                    """,
                    (remote_url, err_msg, now),
                )
            return {"ok": False, "status": "fallback", "mode": "remote_bundle", "message": err_msg}

    # Mode B: Re-seed built-in catalog + attempt live bank page fetch
    seed_if_empty()
    cards, wallet_items, _, _ = _load_all_context()
    owned_card_ids = {w["card_id"] for w in wallet_items}
    if payload.target == "wallet":
        target_cards = [c for c in cards if c["id"] in owned_card_ids]
    elif payload.target == "bank" and payload.bank_id and payload.bank_id != "all":
        target_cards = [c for c in cards if c["bank_id"] == payload.bank_id]
    else:
        target_cards = cards

    # Try probing up to 5 distinct official URLs quickly so UI stays responsive
    probed = 0
    live_ok = 0
    extracted_total = 0
    seen_urls: set[str] = set()
    first_error = ""

    for c in target_cards:
        url = c["official_url"]
        if url in seen_urls or probed >= 5:
            continue
        seen_urls.add(url)
        probed += 1
        ok, content, _ = fetch_url_text(url, timeout=4)
        if ok:
            live_ok += 1
            rules = parse_promo_text_deterministic(
                text=content,
                card_id=c["id"],
                default_currency=c["primary_currency"],
                source_url=url,
            )
            if rules:
                with get_conn() as conn:
                    for r in rules:
                        _insert_promo_record(conn, r)
                    conn.execute("UPDATE promos SET last_synced_at = ? WHERE card_id = ?", (now, c["id"]))
                extracted_total += len(rules)
        else:
            if not first_error:
                first_error = content
            # Stop early if environment has no external DNS/network
            if "網路" in content or "連線失敗" in content:
                break

    with get_conn() as conn:
        banks_cnt = conn.execute("SELECT COUNT(*) FROM banks").fetchone()[0]
        cards_cnt = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
        promos_cnt = conn.execute("SELECT COUNT(*) FROM promos WHERE is_active = 1").fetchone()[0]
        if live_ok > 0:
            status = "success"
            mode = "live_batch_sync"
            msg = f"手動更新完成！成功連線 {live_ok}/{probed} 個銀行官網，新增／更新 {extracted_total} 條規則（全台 {banks_cnt} 家銀行、{cards_cnt} 張卡、{promos_cnt} 條優惠）。"
        else:
            status = "fallback"
            mode = "catalog_verified"
            msg = f"已核對並同步內建最新 2026 全台 {banks_cnt} 家銀行（{cards_cnt} 張卡、{promos_cnt} 條優惠）。官網即時抓取受限（{first_error or '離線環境'}），可改貼上最新條文或提供遠端 JSON 網址更新。"
        conn.execute(
            """
            INSERT INTO sync_logs (card_id, status, mode, url_fetched, rules_extracted, message, created_at)
            VALUES (NULL, ?, ?, '', ?, ?, ?)
            """,
            (status, mode, extracted_total, msg, now),
        )

    return {
        "ok": True,
        "status": status,
        "mode": mode,
        "probed": probed,
        "live_ok": live_ok,
        "rules_extracted": extracted_total,
        "banks_count": banks_cnt,
        "cards_count": cards_cnt,
        "promos_count": promos_cnt,
        "message": msg,
    }


@app.post("/api/cards/{card_id}/sync")
def sync_card_promos(card_id: str):
    """Attempt live official webpage fetch + AI/rule parse, logging every attempt into SQLite."""
    now = datetime.now().isoformat(timespec="seconds")
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="找不到指定信用卡")
        card = _row_to_card(row)

    ok, content, http_status = fetch_url_text(card["official_url"])
    extracted: list[dict[str, Any]] = []
    mode = "html_parser"

    if ok:
        ai_ok, ai_rules, _ = parse_promo_text_with_gemini(
            text=content,
            card_id=card_id,
            card_name=card["name"],
            default_currency=card["primary_currency"],
            source_url=card["official_url"],
        )
        if ai_ok and ai_rules:
            extracted = ai_rules
            mode = "gemini_ai"
        else:
            extracted = parse_promo_text_deterministic(
                text=content,
                card_id=card_id,
                default_currency=card["primary_currency"],
                source_url=card["official_url"],
            )
            mode = "html_parser"

        with get_conn() as conn:
            for r in extracted:
                _insert_promo_record(conn, r)
            conn.execute(
                "UPDATE promos SET last_synced_at = ? WHERE card_id = ?",
                (now, card_id),
            )
            msg = f"成功擷取官網（{http_status}），解析並更新 {len(extracted)} 條優惠規則（模式：{mode}）"
            conn.execute(
                """
                INSERT INTO sync_logs (card_id, status, mode, url_fetched, rules_extracted, message, created_at)
                VALUES (?, 'success', ?, ?, ?, ?, ?)
                """,
                (card_id, mode, card["official_url"], len(extracted), msg, now),
            )
        return {
            "ok": True,
            "status": "success",
            "mode": mode,
            "http_status": http_status,
            "rules_extracted": len(extracted),
            "extracted": extracted,
            "message": msg,
        }

    with get_conn() as conn:
        existing_cnt = conn.execute(
            "SELECT COUNT(*) FROM promos WHERE card_id = ? AND is_active = 1", (card_id,)
        ).fetchone()[0]
        msg = f"{content}；目前維持離線 SQLite 快取（共 {existing_cnt} 條已驗證規則）。你也可以直接貼上官網／部落格條文進行離線智慧解析！"
        conn.execute(
            """
            INSERT INTO sync_logs (card_id, status, mode, url_fetched, rules_extracted, message, created_at)
            VALUES (?, 'fallback', 'offline_cache', ?, 0, ?, ?)
            """,
            (card_id, card["official_url"], msg, now),
        )
    return {
        "ok": False,
        "status": "fallback",
        "mode": "offline_cache",
        "http_status": http_status,
        "rules_extracted": 0,
        "extracted": [],
        "message": msg,
    }


@app.post("/api/parse-promo")
def parse_promo_endpoint(payload: ParsePromoRequest):
    """Parse pasted promo announcement text or a URL using Gemini AI (if configured) or deterministic Chinese rule parser."""
    now = datetime.now().isoformat(timespec="seconds")
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM cards WHERE id = ?", (payload.card_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="找不到指定信用卡")
        card = _row_to_card(row)

    source_text = payload.raw_text.strip()
    source_url = payload.url.strip() or card["official_url"]
    fetch_note = ""

    if not source_text and payload.url.strip():
        ok, content, http_status = fetch_url_text(payload.url.strip())
        if not ok:
            raise HTTPException(status_code=400, detail=f"{content}。請直接複製網頁內的優惠條文貼到下方文字框即可離線解析。")
        source_text = content
        fetch_note = f"（已擷取網頁 {http_status}）"

    if not source_text:
        raise HTTPException(status_code=400, detail="請貼上優惠條文內容或提供有效網址")

    ai_ok, rules, _ = parse_promo_text_with_gemini(
        text=source_text,
        card_id=payload.card_id,
        card_name=card["name"],
        default_currency=card["primary_currency"],
        source_url=source_url,
    )
    if ai_ok and rules:
        mode = "gemini_ai"
    else:
        rules = parse_promo_text_deterministic(
            text=source_text,
            card_id=payload.card_id,
            default_currency=card["primary_currency"],
            source_url=source_url,
        )
        mode = "text_parser"

    if payload.save_to_db and rules:
        with get_conn() as conn:
            for r in rules:
                _insert_promo_record(conn, r)
            conn.execute(
                """
                INSERT INTO sync_logs (card_id, status, mode, url_fetched, rules_extracted, message, created_at)
                VALUES (?, 'success', ?, ?, ?, ?, ?)
                """,
                (
                    payload.card_id,
                    mode,
                    source_url,
                    len(rules),
                    f"已從條文解析並寫入 {len(rules)} 條優惠規則{fetch_note}",
                    now,
                ),
            )

    return {
        "ok": True,
        "mode": mode,
        "saved": payload.save_to_db and len(rules) > 0,
        "rules_count": len(rules),
        "rules": rules,
        "message": (
            f"解析完成，共辨識出 {len(rules)} 條規則{fetch_note}"
            if rules
            else "未能從文字中辨識出明確的回饋比例或折扣數字，請確認包含例如「5%」、「滿500折100」或「每18元1哩」等描述。"
        ),
    }


@app.get("/api/sync-logs")
def list_sync_logs(limit: int = 25):
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT l.*, c.name AS card_name
            FROM sync_logs l
            LEFT JOIN cards c ON c.id = l.card_id
            ORDER BY l.id DESC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/catalog-bundle")
def get_catalog_bundle():
    """Export full Taiwan 33-bank catalog JSON for standalone offline APK & OTA updates."""
    from seed_data import DEFAULT_WALLET

    with get_conn() as conn:
        banks = [dict(r) for r in conn.execute("SELECT * FROM banks ORDER BY id ASC").fetchall()]
        cards = [_row_to_card(r) for r in conn.execute("SELECT * FROM cards ORDER BY sort_order ASC, name ASC").fetchall()]
        rates = [dict(r) for r in conn.execute("SELECT * FROM currency_rates ORDER BY twd_per_unit DESC, currency_code ASC").fetchall()]
        promos = [_row_to_promo(r) for r in conn.execute("SELECT * FROM promos WHERE is_active = 1 ORDER BY card_id, promo_type, id").fetchall()]
    return {
        "version": "2.0.0",
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "banks": banks,
        "cards": cards,
        "currency_rates": rates,
        "promos": promos,
        "default_wallet": DEFAULT_WALLET,
    }


@app.get("/api/backup/export")
def export_backup():
    with get_conn() as conn:
        wallet = [dict(r) for r in conn.execute("SELECT * FROM user_wallet").fetchall()]
        profiles = _load_profiles(conn)
        rates = [dict(r) for r in conn.execute("SELECT * FROM currency_rates").fetchall()]
        promos = [_row_to_promo(r) for r in conn.execute("SELECT * FROM promos").fetchall()]
    return {
        "exported_at": datetime.now().isoformat(timespec="seconds"),
        "version": "2.0",
        "wallet": wallet,
        "profiles": profiles,
        "currency_rates": rates,
        "promos": promos,
    }


@app.post("/api/backup/import")
def import_backup(payload: dict[str, Any]):
    now = datetime.now().isoformat(timespec="seconds")
    with get_conn() as conn:
        if isinstance(payload.get("wallet"), list):
            conn.execute("DELETE FROM carry_profile_cards")
            conn.execute("DELETE FROM user_wallet")
            card_to_wid: dict[str, str] = {}
            for w in payload["wallet"]:
                net = w.get("selected_network", "VISA")
                tier = w.get("selected_tier", "御璽卡")
                wid = w.get("wallet_id") or make_wallet_id(w["card_id"], net, tier)
                card_to_wid.setdefault(w["card_id"], wid)
                conn.execute(
                    """
                    INSERT OR REPLACE INTO user_wallet
                    (wallet_id, card_id, selected_network, selected_tier, is_active, monthly_spent_twd, notes, added_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        wid,
                        w["card_id"],
                        net,
                        tier,
                        1,
                        int(w.get("monthly_spent_twd", 0)),
                        w.get("notes", ""),
                        w.get("added_at", now),
                    ),
                )
        if isinstance(payload.get("profiles"), list) and payload["profiles"]:
            conn.execute("DELETE FROM carry_profile_cards")
            conn.execute("DELETE FROM carry_profiles")
            owned_wids = {r[0] for r in conn.execute("SELECT wallet_id FROM user_wallet").fetchall()}
            card_first_wid = {}
            for r in conn.execute("SELECT wallet_id, card_id FROM user_wallet").fetchall():
                card_first_wid.setdefault(r["card_id"], r["wallet_id"])
            for prof in payload["profiles"]:
                conn.execute(
                    "INSERT INTO carry_profiles (id, name, icon, is_active, created_at) VALUES (?, ?, ?, ?, ?)",
                    (
                        prof["id"],
                        prof["name"],
                        prof.get("icon", "🎒"),
                        1 if prof.get("is_active") else 0,
                        prof.get("created_at", now),
                    ),
                )
                raw_ids = prof.get("wallet_ids") or prof.get("card_ids") or []
                for rid in raw_ids:
                    wid = rid if rid in owned_wids else card_first_wid.get(rid)
                    if wid:
                        conn.execute(
                            "INSERT OR IGNORE INTO carry_profile_cards (profile_id, wallet_id) VALUES (?, ?)",
                            (prof["id"], wid),
                        )
        if isinstance(payload.get("currency_rates"), list):
            for r in payload["currency_rates"]:
                conn.execute(
                    "UPDATE currency_rates SET twd_per_unit = ? WHERE currency_code = ?",
                    (float(r["twd_per_unit"]), r["currency_code"]),
                )
        if isinstance(payload.get("promos"), list):
            for p in payload["promos"]:
                _insert_promo_record(conn, p)
    return {"ok": True}


# ---------- Static Frontend Hosting (supports both /assets/* and relative ./* for APK WebView) ----------

if FRONTEND_DIR.exists():
    app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIR)), name="assets")


@app.get("/")
def serve_index():
    index_file = FRONTEND_DIR / "index.html"
    if not index_file.exists():
        return {"message": "Frontend not built yet"}
    return FileResponse(str(index_file))


@app.get("/{filename}")
def serve_root_asset(filename: str):
    if filename in ("styles.css", "app.js", "offline_engine.js", "catalog_bundle.json", "manifest.json"):
        target = FRONTEND_DIR / filename
        if target.exists():
            return FileResponse(str(target))
    raise HTTPException(status_code=404, detail="Not Found")
