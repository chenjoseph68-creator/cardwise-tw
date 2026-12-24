import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

DB_PATH = Path(os.environ.get("CARDWISE_DB_PATH", Path(__file__).parent / "cardwise.db"))


@contextmanager
def get_conn():
    conn = sqlite3.connect(str(DB_PATH), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _ensure_column(conn, table: str, col: str, ddl: str):
    cols = [r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]
    if col not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")


def init_db():
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS banks (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                short_name TEXT NOT NULL,
                official_url TEXT NOT NULL,
                registration_url TEXT NOT NULL DEFAULT '',
                accent_color TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cards (
                id TEXT PRIMARY KEY,
                bank_id TEXT NOT NULL REFERENCES banks(id),
                name TEXT NOT NULL,
                category TEXT NOT NULL,
                networks TEXT NOT NULL,
                tiers TEXT NOT NULL,
                primary_currency TEXT NOT NULL,
                annual_fee_note TEXT NOT NULL,
                official_url TEXT NOT NULL,
                accent_color TEXT NOT NULL,
                summary TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 100
            );

            CREATE TABLE IF NOT EXISTS user_wallet (
                card_id TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
                selected_network TEXT NOT NULL,
                selected_tier TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                monthly_spent_twd INTEGER NOT NULL DEFAULT 0,
                notes TEXT NOT NULL DEFAULT '',
                added_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS carry_profiles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                icon TEXT NOT NULL DEFAULT '🎒',
                is_active INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS carry_profile_cards (
                profile_id TEXT NOT NULL REFERENCES carry_profiles(id) ON DELETE CASCADE,
                card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
                PRIMARY KEY (profile_id, card_id)
            );

            CREATE TABLE IF NOT EXISTS currency_rates (
                currency_code TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                unit_label TEXT NOT NULL,
                twd_per_unit REAL NOT NULL,
                default_twd_per_unit REAL NOT NULL,
                description TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS promos (
                id TEXT PRIMARY KEY,
                card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                promo_type TEXT NOT NULL,
                stacking_mode TEXT NOT NULL DEFAULT 'additive',
                rate_type TEXT NOT NULL,
                rate_value REAL NOT NULL,
                reward_currency TEXT NOT NULL,
                channel TEXT NOT NULL DEFAULT 'all',
                region TEXT NOT NULL DEFAULT 'all',
                payment_methods TEXT NOT NULL DEFAULT '["all"]',
                merchant_categories TEXT NOT NULL DEFAULT '["all"]',
                merchant_keywords TEXT NOT NULL DEFAULT '[]',
                requires_registration INTEGER NOT NULL DEFAULT 0,
                registration_info TEXT NOT NULL DEFAULT '',
                registration_url TEXT NOT NULL DEFAULT '',
                user_registered INTEGER NOT NULL DEFAULT 0,
                min_spend INTEGER NOT NULL DEFAULT 0,
                cap_original_units REAL,
                cap_period TEXT NOT NULL DEFAULT 'unlimited',
                waives_overseas_fee INTEGER NOT NULL DEFAULT 0,
                network_restriction TEXT,
                tier_restriction TEXT,
                exclusions TEXT NOT NULL DEFAULT '',
                valid_from TEXT NOT NULL,
                valid_to TEXT NOT NULL,
                source_url TEXT NOT NULL DEFAULT '',
                source_type TEXT NOT NULL DEFAULT 'official_seed',
                last_synced_at TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS sync_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                card_id TEXT,
                status TEXT NOT NULL,
                mode TEXT NOT NULL,
                url_fetched TEXT NOT NULL DEFAULT '',
                rules_extracted INTEGER NOT NULL DEFAULT 0,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )
        # Safe migrations for pre-existing DBs
        _ensure_column(conn, "banks", "registration_url", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "promos", "registration_url", "TEXT NOT NULL DEFAULT ''")


def seed_if_empty():
    from seed_data import BANKS, CARDS, CURRENCY_RATES, DEFAULT_WALLET, PROMOS

    now = datetime.now().isoformat(timespec="seconds")
    with get_conn() as conn:
        for bank in BANKS:
            reg_url = bank.get("registration_url") or bank["official_url"]
            conn.execute(
                """
                INSERT INTO banks (id, name, short_name, official_url, registration_url, accent_color)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    registration_url = CASE WHEN banks.registration_url = '' THEN excluded.registration_url ELSE banks.registration_url END
                """,
                (
                    bank["id"],
                    bank["name"],
                    bank["short_name"],
                    bank["official_url"],
                    reg_url,
                    bank["accent_color"],
                ),
            )

        for rate in CURRENCY_RATES:
            conn.execute(
                """
                INSERT OR IGNORE INTO currency_rates
                (currency_code, display_name, unit_label, twd_per_unit, default_twd_per_unit, description)
                VALUES (:currency_code, :display_name, :unit_label, :twd_per_unit, :default_twd_per_unit, :description)
                """,
                rate,
            )

        for card in CARDS:
            conn.execute(
                """
                INSERT OR IGNORE INTO cards
                (id, bank_id, name, category, networks, tiers, primary_currency, annual_fee_note, official_url, accent_color, summary, sort_order)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    card["id"],
                    card["bank_id"],
                    card["name"],
                    card["category"],
                    json.dumps(card["networks"], ensure_ascii=False),
                    json.dumps(card["tiers"], ensure_ascii=False),
                    card["primary_currency"],
                    card["annual_fee_note"],
                    card["official_url"],
                    card["accent_color"],
                    card["summary"],
                    card["sort_order"],
                ),
            )

        for promo in PROMOS:
            conn.execute(
                """
                INSERT OR IGNORE INTO promos (
                    id, card_id, title, promo_type, stacking_mode, rate_type, rate_value,
                    reward_currency, channel, region, payment_methods, merchant_categories,
                    merchant_keywords, requires_registration, registration_info, registration_url,
                    user_registered, min_spend, cap_original_units, cap_period, waives_overseas_fee,
                    network_restriction, tier_restriction, exclusions, valid_from, valid_to,
                    source_url, source_type, last_synced_at, is_active
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    promo["id"],
                    promo["card_id"],
                    promo["title"],
                    promo["promo_type"],
                    promo.get("stacking_mode", "additive"),
                    promo["rate_type"],
                    promo["rate_value"],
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
                    promo.get("min_spend", 0),
                    promo.get("cap_original_units"),
                    promo.get("cap_period", "unlimited"),
                    1 if promo.get("waives_overseas_fee") else 0,
                    promo.get("network_restriction"),
                    promo.get("tier_restriction"),
                    promo.get("exclusions", ""),
                    promo["valid_from"],
                    promo["valid_to"],
                    promo.get("source_url", ""),
                    promo.get("source_type", "official_seed"),
                    now,
                    1,
                ),
            )

        wallet_count = conn.execute("SELECT COUNT(*) FROM user_wallet").fetchone()[0]
        if wallet_count == 0:
            for item in DEFAULT_WALLET:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO user_wallet
                    (card_id, selected_network, selected_tier, is_active, monthly_spent_twd, notes, added_at)
                    VALUES (?, ?, ?, 1, 0, ?, ?)
                    """,
                    (
                        item["card_id"],
                        item["selected_network"],
                        item["selected_tier"],
                        item.get("notes", ""),
                        now,
                    ),
                )

        # Seed starter carry profiles (preserving user's existing owned cards in the default outing profile)
        profile_count = conn.execute("SELECT COUNT(*) FROM carry_profiles").fetchone()[0]
        if profile_count == 0:
            conn.execute(
                "INSERT INTO carry_profiles (id, name, icon, is_active, created_at) VALUES (?, ?, ?, 1, ?)",
                ("outing_now", "本次出門帶的卡", "🎒", now),
            )
            conn.execute(
                "INSERT INTO carry_profiles (id, name, icon, is_active, created_at) VALUES (?, ?, ?, 0, ?)",
                ("japan_trip", "日本／海外旅遊卡包", "✈️", now),
            )
            conn.execute(
                "INSERT INTO carry_profiles (id, name, icon, is_active, created_at) VALUES (?, ?, ?, 0, ?)",
                ("online_pay", "網購／行動支付卡包", "📱", now),
            )
            owned_ids = [r[0] for r in conn.execute("SELECT card_id FROM user_wallet").fetchall()]
            # Pre-populate default outing profile with up to 5 of the user's owned cards
            for cid in owned_ids[:5]:
                conn.execute(
                    "INSERT OR IGNORE INTO carry_profile_cards (profile_id, card_id) VALUES ('outing_now', ?)",
                    (cid,),
                )
