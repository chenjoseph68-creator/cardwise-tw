"""
Export the full Taiwan 33-bank credit card & promo catalog from SQLite (or fresh seed)
into frontend/catalog_bundle.json so the standalone Android APK works 100% offline.
"""
import json
from datetime import datetime
from pathlib import Path

from database import get_conn, init_db, seed_if_empty
from seed_data import DEFAULT_WALLET

OUT_PATH = Path(__file__).parent.parent / "frontend" / "catalog_bundle.json"


def export_bundle(out_path: Path = OUT_PATH) -> dict:
    init_db()
    seed_if_empty()

    with get_conn() as conn:
        banks = [dict(r) for r in conn.execute("SELECT * FROM banks ORDER BY id ASC").fetchall()]
        cards = []
        for r in conn.execute("SELECT * FROM cards ORDER BY sort_order ASC, name ASC").fetchall():
            d = dict(r)
            d["networks"] = json.loads(d["networks"])
            d["tiers"] = json.loads(d["tiers"])
            cards.append(d)

        rates = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM currency_rates ORDER BY twd_per_unit DESC, currency_code ASC"
            ).fetchall()
        ]

        promos = []
        for r in conn.execute(
            "SELECT * FROM promos WHERE is_active = 1 ORDER BY card_id, promo_type, id"
        ).fetchall():
            d = dict(r)
            d["payment_methods"] = json.loads(d["payment_methods"])
            d["merchant_categories"] = json.loads(d["merchant_categories"])
            d["merchant_keywords"] = json.loads(d["merchant_keywords"])
            d["requires_registration"] = bool(d["requires_registration"])
            d["user_registered"] = False  # clean default for fresh APK installs
            d["waives_overseas_fee"] = bool(d["waives_overseas_fee"])
            d["is_active"] = True
            promos.append(d)

    bundle = {
        "version": "2.0.0",
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "banks": banks,
        "cards": cards,
        "currency_rates": rates,
        "promos": promos,
        "default_wallet": DEFAULT_WALLET,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(bundle, ensure_ascii=False, indent=2), encoding="utf-8")
    return bundle


if __name__ == "__main__":
    data = export_bundle()
    print(
        f"Exported catalog_bundle.json: {len(data['banks'])} banks, "
        f"{len(data['cards'])} cards, {len(data['promos'])} promos, "
        f"{len(data['currency_rates'])} currencies -> {OUT_PATH}"
    )
