import json
import os
import re
import urllib.error
import urllib.request
from datetime import date, datetime
from html.parser import HTMLParser
from typing import Any


class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self._skip = False
        self.chunks: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript", "svg"):
            self._skip = True

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript", "svg"):
            self._skip = False
        elif tag in ("p", "div", "li", "tr", "br", "h1", "h2", "h3", "h4"):
            self.chunks.append("\n")

    def handle_data(self, data):
        if not self._skip:
            text = data.strip()
            if text:
                self.chunks.append(text + " ")


def html_to_text(html: str) -> str:
    parser = _TextExtractor()
    parser.feed(html)
    raw = "".join(parser.chunks)
    lines = [re.sub(r"\s+", " ", line).strip() for line in raw.splitlines()]
    return "\n".join(line for line in lines if len(line) >= 2)


def fetch_url_text(url: str, timeout: int = 10) -> tuple[bool, str, str]:
    """Fetch URL via urllib and extract readable text. Returns (ok, text_or_error, raw_status)."""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
                "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
            ),
            "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read().decode("utf-8", errors="ignore")
            text = html_to_text(body)
            return True, text, f"HTTP {status}"
    except urllib.error.HTTPError as e:
        return False, f"官網回應 HTTP {e.code}：{e.reason}", f"HTTP {e.code}"
    except urllib.error.URLError as e:
        return False, f"無法連線至外部網址（沙盒網路隔離或 DNS 限制：{e.reason}）", "NETWORK_RESTRICTED"
    except Exception as e:
        return False, f"擷取失敗：{e}", "ERROR"


def _normalize_date(year_str: str, month_str: str, day_str: str) -> str:
    y = int(year_str)
    if y < 1911:  # ROC calendar year e.g. 115 -> 2026
        y += 1911
    m = max(1, min(12, int(month_str)))
    d = max(1, min(31, int(day_str)))
    return f"{y:04d}-{m:02d}-{d:02d}"


def _detect_currency(text: str, default_currency: str) -> str:
    checks = [
        ("LINE POINTS", "LINE_POINTS"),
        ("LINE POINT", "LINE_POINTS"),
        ("OPENPOINT", "OPENPOINT"),
        ("小樹點", "SMALL_TREE_PTS"),
        ("好多金", "HAODUO_GOLD"),
        ("mo幣", "MO_COIN"),
        ("mo 幣", "MO_COIN"),
        ("蝦幣", "SHOPEE_COIN"),
        ("星展現金積點", "DBS_CASH_PTS"),
        ("現金積點", "DBS_CASH_PTS"),
        ("飛行積金", "DBS_FLIGHT_PTS"),
        ("長榮哩程", "EVA_MILES"),
        ("無限萬哩遊", "EVA_MILES"),
        ("富邦紅利", "FUBON_BONUS"),
        ("華南紅利", "HNCB_BONUS"),
        ("玉山e point", "ESUN_EPOINT"),
        ("玉山 e point", "ESUN_EPOINT"),
        ("e point", "ESUN_EPOINT"),
        ("台新Point", "TAISHIN_POINT"),
        ("台新 Point", "TAISHIN_POINT"),
        ("豐點", "SINOPAC_POINT"),
        ("T Points", "T_POINTS"),
        ("街口幣", "JKO_COIN"),
        ("遠傳幣", "FRIDAY_COIN"),
        ("Gogoro", "GOGORO_PTS"),
        ("P幣", "P_COIN"),
        ("P 幣", "P_COIN"),
        ("中信點", "CTBC_POINT"),
        ("Hami Point", "HAMI_POINT"),
        ("和泰Points", "HOTAI_POINTS"),
        ("和泰 Points", "HOTAI_POINTS"),
        ("胖達幣", "PANDA_COIN"),
        ("A金", "AGODA_CASH"),
        ("SOGO金", "SOGO_GOLD"),
        ("星宇", "STARLUX_MILES"),
        ("COSMILE", "STARLUX_MILES"),
        ("亞洲萬里通", "ASIA_MILES"),
        ("華航哩程", "CAL_MILES"),
        ("ANA哩程", "ANA_MILES"),
        ("哩程", "CAL_MILES"),
        ("萬豪", "MARRIOTT_PTS"),
        ("101 Point", "POINT_101"),
        ("超象點", "BROTHERS_PTS"),
        ("現金回饋", "TWD_CASH"),
        ("刷卡金", "TWD_CASH"),
        ("現折", "TWD_CASH"),
        ("折扣", "TWD_CASH"),
        ("紅利", "CTBC_BONUS"),
    ]
    upper = text.upper()
    for kw, code in checks:
        if kw.upper() in upper:
            return code
    return default_currency


def parse_promo_text_deterministic(
    text: str,
    card_id: str,
    default_currency: str,
    source_url: str = "",
) -> list[dict[str, Any]]:
    """
    Rule-based Traditional Chinese credit card promo parser.
    Splits announcements into candidate clauses and extracts rate, dates, caps, min spend,
    registration requirements, channel/region/payment constraints, and exclusions.
    """
    today = date.today()
    default_from = today.strftime("%Y-%m-01")
    default_to = f"{today.year}-12-31"

    # Extract global date range if stated at top
    date_range_re = re.compile(
        r"(\d{3,4})[./年-](\d{1,2})[./月-](\d{1,2})日?\s*[~～至-]\s*(\d{3,4})?[./年-]?(\d{1,2})[./月-](\d{1,2})日?"
    )
    global_from, global_to = default_from, default_to
    m_global = date_range_re.search(text)
    if m_global:
        y1, m1, d1, y2, m2, d2 = m_global.groups()
        global_from = _normalize_date(y1, m1, d1)
        global_to = _normalize_date(y2 or y1, m2, d2)

    # Split into logical blocks / bullet lines
    blocks = [b.strip() for b in re.split(r"\n+|(?=【)|(?=《)", text) if len(b.strip()) >= 8]
    if not blocks:
        blocks = [text.strip()] if text.strip() else []

    extracted: list[dict[str, Any]] = []
    seen_titles = set()

    for idx, block in enumerate(blocks):
        pct_match = re.search(r"(\d+(?:\.\d+)?)\s*%", block)
        per_twd_match = re.search(r"(?:每|消費)?\s*(?:NT\$?|新台幣)?\s*(\d+(?:\.\d+)?)\s*元\s*(?:=|累積|回饋|享|換)\s*1\s*(?:哩|點)", block)
        fixed_match = re.search(r"(?:現折|折扣|折抵|折)\s*(?:NT\$?)?\s*(\d{2,5})\s*元", block)

        if not (pct_match or per_twd_match or fixed_match):
            continue

        if per_twd_match:
            rate_type = "per_twd"
            rate_value = float(per_twd_match.group(1))
        elif fixed_match and not pct_match:
            rate_type = "fixed_discount"
            rate_value = float(fixed_match.group(1))
        else:
            rate_type = "percent"
            rate_value = float(pct_match.group(1))
            if rate_value <= 0 or rate_value > 50:
                continue

        # Dates
        v_from, v_to = global_from, global_to
        dm = date_range_re.search(block)
        if dm:
            y1, m1, d1, y2, m2, d2 = dm.groups()
            v_from = _normalize_date(y1, m1, d1)
            v_to = _normalize_date(y2 or y1, m2, d2)

        # Region
        if any(k in block for k in ("日韓", "日本", "韓國", "日、韓")):
            region = "japan_korea"
        elif any(k in block for k in ("國外", "海外", "外幣")):
            region = "overseas"
        elif "國內" in block and "國外" not in block:
            region = "domestic"
        else:
            region = "all"

        # Channel
        if any(k in block for k in ("實體店", "實體商店", "實體門市", "面對面", "實體卡")):
            channel = "physical"
        elif any(k in block for k in ("線上", "網購", "官網", "APP", "平台", "電商")):
            channel = "online"
        else:
            channel = "all"

        # Payment methods
        payment_methods = []
        if "icash Pay" in block or "icashPay" in block:
            payment_methods.append("icash_pay")
        if "街口支付" in block or "PayPay" in block:
            payment_methods.append("jko_pay")
        if "台新Pay" in block or "台新 Pay" in block:
            payment_methods.append("taishin_pay")
        if "Pi拍錢包" in block or "Pi 拍錢包" in block:
            payment_methods.append("pi_wallet")
        if "LINE Pay" in block and "LINE Pay卡" not in block and "LINE Pay信用卡" not in block:
            payment_methods.append("line_pay")
        if "中油Pay" in block or "中油 Pay" in block:
            payment_methods.append("cpc_pay")
        if "Hami Pay" in block:
            payment_methods.append("hami_pay")
        if "Apple Pay" in block or "Google Pay" in block:
            payment_methods.append("apple_google_pay")
        if "限實體卡" in block or "實體信用卡" in block:
            payment_methods = ["physical_card"]
        if not payment_methods:
            payment_methods = ["all"]

        # Categories & keywords
        categories = []
        keywords = []
        cat_map = {
            "dining": ["餐飲", "餐廳", "美食", "星巴克", "壽司郎", "咖啡"],
            "department": ["百貨", "SOGO", "101", "LaLaport", "漢神", "環球", "南紡", "高島屋", "新光三越", "三井", "微風南山", "中友"],
            "convenience": ["7-11", "7-ELEVEN", "超商", "全家", "康是美", "全聯", "大全聯"],
            "gas": ["加油", "中油"],
            "travel_hotel": ["訂房", "飯店", "航空", "機票", "旅遊", "Agoda", "萬豪", "華航", "星宇", "易遊網"],
            "delivery": ["外送", "foodpanda", "Uber Eats"],
            "ecommerce": ["網購", "電商", "momo", "PChome", "蝦皮", "Amazon", "酷澎", "燦坤"],
            "telecom": ["電信", "中華電信", "神腦", "遠傳"],
            "transit": ["交通", "捷運", "高鐵", "悠遊卡", "yoxi", "iRent", "55688", "大車隊", "Gogoro", "Suica"],
            "entertainment": ["電影", "影城", "售票", "遊戲", "影音", "Netflix", "Steam", "ChatGPT", "秀泰"],
        }
        known_brands = [
            "星巴克", "7-ELEVEN", "7-11", "全家", "大全聯", "全聯", "壽司郎", "SOGO", "台北101", "LaLaport",
            "新光三越", "三井", "Agoda", "foodpanda", "中油", "萬豪", "華航", "星宇", "易遊網", "中華電信",
            "遠傳", "Gogoro", "55688", "台灣大車隊", "ChatGPT", "Netflix", "Steam", "momo", "PChome",
            "蝦皮", "康是美", "家樂福", "酷澎", "秀泰", "漢神", "漢神巨蛋", "環球", "南紡", "高島屋", "燦坤",
        ]
        for cat, kws in cat_map.items():
            if any(k.lower() in block.lower() for k in kws):
                categories.append(cat)
        for brand in known_brands:
            if brand.lower() in block.lower():
                keywords.append(brand)
        if not categories:
            categories = ["all"]

        # Registration
        req_reg = any(k in block for k in ("需登錄", "須登錄", "登錄", "領券", "限量"))
        if "免登錄" in block:
            req_reg = False
        reg_info = ""
        if req_reg:
            reg_parts = re.findall(r"(?:每[週月日].{0,14}(?:登錄|名|領券)|限量\s*[\d,]+\s*名|須完成.{0,16}登錄|需.{0,12}登錄)", block)
            reg_info = "；".join(dict.fromkeys(reg_parts)) if reg_parts else "需於官網／APP 完成活動登錄"

        # Min spend
        min_spend = 0
        ms_match = re.search(r"(?:單筆|累計|消費)?滿\s*(?:NT\$?)?\s*([\d,]+)\s*元", block)
        if ms_match:
            min_spend = int(ms_match.group(1).replace(",", ""))

        # Cap
        cap_units = None
        cap_period = "unlimited"
        cap_match = re.search(r"上限\s*(?:NT\$?)?\s*([\d,]+)\s*(點|元|哩|幣|A金|元刷卡金)?", block)
        if cap_match:
            cap_units = float(cap_match.group(1).replace(",", ""))
            if "每筆" in block or "單筆" in block:
                cap_period = "per_tx"
            elif "每季" in block:
                cap_period = "quarterly"
            else:
                cap_period = "monthly"

        # Network restriction
        net_res = None
        if "限JCB" in block.replace(" ", "") or "JCB卡限定" in block:
            net_res = "JCB"
        elif "限Visa" in block.replace(" ", "") or "Visa卡限定" in block:
            net_res = "VISA"
        elif "限Mastercard" in block.replace(" ", ""):
            net_res = "Mastercard"

        waives_fee = any(k in block for k in ("免海外手續費", "免1.5%", "免收海外交易手續費"))
        currency = _detect_currency(block, default_currency)

        # Clean title
        title = re.sub(r"\s+", " ", block).strip()
        if len(title) > 46:
            title = title[:44] + "…"
        if title in seen_titles:
            continue
        seen_titles.add(title)

        stacking = "additive" if ("加碼" in block or "另享" in block or "再享" in block) else "override_base"
        promo_type = "campaign" if (req_reg or cap_units is not None or min_spend > 0) else "bonus"

        extracted.append(
            {
                "id": f"parsed_{card_id}_{int(datetime.now().timestamp())}_{idx}",
                "card_id": card_id,
                "title": title,
                "promo_type": promo_type,
                "stacking_mode": stacking,
                "rate_type": rate_type,
                "rate_value": rate_value,
                "reward_currency": currency,
                "channel": channel,
                "region": region,
                "payment_methods": payment_methods,
                "merchant_categories": categories,
                "merchant_keywords": keywords,
                "requires_registration": req_reg,
                "registration_info": reg_info,
                "user_registered": False,
                "min_spend": min_spend,
                "cap_original_units": cap_units,
                "cap_period": cap_period,
                "waives_overseas_fee": waives_fee,
                "network_restriction": net_res,
                "tier_restriction": None,
                "exclusions": block[:160],
                "valid_from": v_from,
                "valid_to": v_to,
                "source_url": source_url,
                "source_type": "text_parser",
            }
        )

    return extracted[:8]


def parse_promo_text_with_gemini(
    text: str,
    card_id: str,
    card_name: str,
    default_currency: str,
    source_url: str = "",
) -> tuple[bool, list[dict[str, Any]], str]:
    """
    If GEMINI_API_KEY is available in environment, call Gemini 2.5 Flash to extract
    structured credit card promo rules as strict JSON.
    """
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        return False, [], "NO_API_KEY"

    prompt = f"""你是台灣信用卡優惠條款結構化專家。請將以下「{card_name}」的優惠條文解析為 JSON 陣列（只輸出 JSON，不要多餘說明）。
每個物件欄位必須符合：
- title: 簡短活動名稱（25字內）
- promo_type: "base" | "bonus" | "campaign"
- stacking_mode: "base" | "override_base" | "additive"
- rate_type: "percent" | "per_twd" | "fixed_discount"
- rate_value: 數字（例如 5% 填 5；NT$18=1哩填 18；折110元填 110）
- reward_currency: 從 ["TWD_CASH","LINE_POINTS","OPENPOINT","CTBC_POINT","HAMI_POINT","HOTAI_POINTS","PANDA_COIN","AGODA_CASH","SOGO_GOLD","CAL_MILES","ANA_MILES","GCC_MILES","MARRIOTT_PTS","POINT_101","BROTHERS_PTS","CTBC_BONUS","SINOPAC_POINT","T_POINTS","ESUN_EPOINT","P_COIN","STARLUX_MILES","TAISHIN_POINT","JKO_COIN","FRIDAY_COIN","GOGORO_PTS","ASIA_MILES"] 擇一，預設 "{default_currency}"
- channel: "all" | "physical" | "online"
- region: "all" | "domestic" | "overseas" | "japan_korea"
- payment_methods: 陣列，元素從 ["all","physical_card","apple_google_pay","line_pay","icash_pay","jko_pay","taishin_pay","pi_wallet","cpc_pay","hami_pay","other_wallet"] 擇一
- merchant_categories: 陣列，從 ["all","dining","department","convenience","gas","travel_hotel","delivery","ecommerce","telecom","transit","entertainment"] 擇一
- merchant_keywords: 指定品牌字串陣列（若不限品牌填 []）
- requires_registration: boolean
- registration_info: 登錄規則與名額說明字串
- min_spend: 最低消費新台幣整數（無則 0）
- cap_original_units: 上限點數或金額（無上限填 null）
- cap_period: "unlimited" | "monthly" | "quarterly" | "per_tx"
- waives_overseas_fee: boolean
- network_restriction: "VISA" | "Mastercard" | "JCB" | null
- exclusions: 注意事項與排除條款簡述
- valid_from: "YYYY-MM-DD"
- valid_to: "YYYY-MM-DD"

條文內容：
{text[:6000]}
"""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={api_key}"
    payload = json.dumps(
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1},
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            raw_json = data["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(raw_json)
            if not isinstance(parsed, list):
                return False, [], "AI 回傳格式非陣列"
            now_ts = int(datetime.now().timestamp())
            cleaned = []
            for i, item in enumerate(parsed[:8]):
                cleaned.append(
                    {
                        "id": f"ai_{card_id}_{now_ts}_{i}",
                        "card_id": card_id,
                        "title": str(item.get("title", "AI 解析優惠"))[:60],
                        "promo_type": item.get("promo_type", "campaign"),
                        "stacking_mode": item.get("stacking_mode", "additive"),
                        "rate_type": item.get("rate_type", "percent"),
                        "rate_value": float(item.get("rate_value", 1.0)),
                        "reward_currency": item.get("reward_currency", default_currency),
                        "channel": item.get("channel", "all"),
                        "region": item.get("region", "all"),
                        "payment_methods": item.get("payment_methods", ["all"]),
                        "merchant_categories": item.get("merchant_categories", ["all"]),
                        "merchant_keywords": item.get("merchant_keywords", []),
                        "requires_registration": bool(item.get("requires_registration", False)),
                        "registration_info": str(item.get("registration_info", "")),
                        "user_registered": False,
                        "min_spend": int(item.get("min_spend", 0) or 0),
                        "cap_original_units": item.get("cap_original_units"),
                        "cap_period": item.get("cap_period", "unlimited"),
                        "waives_overseas_fee": bool(item.get("waives_overseas_fee", False)),
                        "network_restriction": item.get("network_restriction"),
                        "tier_restriction": None,
                        "exclusions": str(item.get("exclusions", "")),
                        "valid_from": str(item.get("valid_from", "2026-01-01")),
                        "valid_to": str(item.get("valid_to", "2026-12-31")),
                        "source_url": source_url,
                        "source_type": "ai_parsed",
                    }
                )
            return True, cleaned, "OK"
    except Exception as e:
        return False, [], f"Gemini API 呼叫失敗：{e}"
