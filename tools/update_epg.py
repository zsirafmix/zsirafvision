#!/usr/bin/env python3
"""ZsirafVision – Magyar TV műsorújság (EPG) frissítő szkript.

Letölti az epgshare01 XMLTV forrásokat (HU1 elsődleges, CZ1 kiegészítő a FEM3 / Filmbox+ One
magyar csatornákhoz), hozzárendeli a public/channels.json magyar adóihoz, és legenerálja
a public/epg.json fájlt az aktuális + következő napok műsorával (Europe/Budapest időzónában).

Futtatás a repó gyökeréből:
    python3 tools/update_epg.py
"""

from __future__ import annotations

import datetime as dt
import gzip
import io
import json
import os
import re
import sys
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from zoneinfo import ZoneInfo

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
CHANNELS_PATH = os.path.join(ROOT, "public", "channels.json")
EPG_PATH = os.path.join(ROOT, "public", "epg.json")

TZ_BUDAPEST = ZoneInfo("Europe/Budapest")
USER_AGENT = "ZsirafVision-EPG-Updater/1.0 (+https://github.com/zsirafmix/zsirafvision)"

HU1_URL = "https://epgshare01.online/epgshare01/epg_ripper_HU1.xml.gz"
CZ1_URL = "https://epgshare01.online/epgshare01/epg_ripper_CZ1.xml.gz"

# Explicit channel.name -> XMLTV channel ID mapping (first available with programmes wins).
# Keeps Hungarian channels accurately mapped even when names/accents/suffixes differ.
EXPLICIT_MAP: dict[str, list[str]] = {
    "BBC Earth Hungary": ["BBC.Earth.hu"],
    "History (Hungary)": ["History.Channel.hu", "The.History.HD.hu"],
    "Investigation Discovery (Hungary)": ["ID:.Investigation.Discovery.hu"],
    "National Geographic (Hungary)": ["National.Geographic.hu", "National.Geographic.HD.hu"],
    "National Geographic Wild (Hungary)": ["National.Geographic.Wild.hu", "National.Geographic.Wild.HD.hu"],
    "Spektrum (Hungary)": ["Spektrum.hu", "Spektrum.HD.hu"],
    "Animal Planet (Hungary)": ["Animal.Planet.HD.hu"],
    "Balaton TV (432p)": ["Balaton.TV.hu"],
    "Prime (Hungary)": ["Prime.hu"],
    "RTL (Hungary)": ["RTL.hu"],
    "RTL Gold (Hungary)": ["RTL.GOLD.hu"],
    "RTL Harom": ["RTL.HÁROM.hu"],
    "RTL Ketto": ["RTL.KETTŐ.hu"],
    "Sorozat+": ["Sorozat+.hu"],
    "Story4": ["Story4.hu"],
    "Story4 Czechia": ["Story4.hu"],
    "Super TV2": ["Super.TV2.hu"],
    "TV2 (Hungary)": ["TV2.hu"],
    "TV2 Sef": ["TV2.Séf.hu"],
    "TV4 (Hungary)": ["TV4.hu"],
    "Travel Channel (Hungary)": ["Travel.Channel.HD.hu"],
    "Viasat 3": ["Viasat.3.hu"],
    "Viasat 6": ["Viasat.6.hu"],
    "Viasat2": ["Viasat.2.hu"],
    "Zalaegerszegi TV (360p)": ["Zeg.TV.hu"],
    "Zenebutik": ["Zenebutik.hu"],
    "AMC Europe Hungary": ["AMC.hu"],
    "AXN CEE": ["AXN.hu"],
    "FILMBOX+ One Magyar": ["Filmbox+.one.(hu).cz"],
    "Film Cafe": ["Film.Café.hu"],
    "Film+ (Hungary)": ["Film+.hu"],
    "Film4": ["Film4.hu"],
    "MAX4 (1080p)": ["Max4.hu"],
    "Magyar Mozi TV": ["Magyar.Mozi.TV.hu"],
    "Mozi+": ["Mozi+.hu"],
    "Moziverzum": ["Moziverzum.hu"],
    "Food Network (Hungary)": ["Food.Network.hu"],
    "BabyFirst (720p)": ["Babyfirst.hu"],
    "Disney Channel (Czech Republic)": ["Disney.Channel.hu"],
    "Disney Channel (Hungary)": ["Disney.Channel.hu"],
    "JimJam": ["JimJam.hu"],
    "Kolyokklub": ["Kölyökklub.hu"],
    "Minimax (Hungary)": ["Minimax.hu"],
    "Nick Jr. (Hungary)": ["Nick.Jr..hu"],
    "Nickelodeon (Hungary)": ["Nickelodeon.hu"],
    "Nicktoons (Czech Republic)": ["Nicktoons.hu"],
    "Nicktoons (Hungary)": ["Nicktoons.hu"],
    "TV2 Kids": ["TV2.Kids.hu"],
    "TV2 Comedy": ["TV2.Comedy.hu"],
    "Euronews Hungarian (720p)": ["Euronews.hu"],
    "M1 (Hungary) HD": ["m1.HD.hu"],
    "Dikh TV": ["Dikh.TV.hu"],
    "M5 (1080p)": ["m5.hu"],
    "Arena4": ["Aréna4.hu"],
    "Eurosport 1 Hungary": ["Eurosport.HD.hu"],
    "Eurosport 2 Hungary": ["Eurosport.2.HD.hu"],
    "M4 Sport (1080p)": ["m4.hu"],
    "Match4 (1080p)": ["Match.4.hu"],
    "Spiler 1": ["Spíler1.TV.hu"],
    "Spiler 2": ["Spíler2.TV.hu"],
    "Sport 1 (Hungary)": ["Sport1.hu"],
    "Sport 2 (Hungary)": ["Sport2.hu"],
    "Love Nature (1080p)": ["Love.Nature.hu"],
    "Love Nature HD (1080p)": ["Love.Nature.hu"],
    "The Fishing & Hunting Channel": ["Fishing.and.Hunting.Channel.hu"],
    "The Fishing & Hunting Channel HD": ["Fishing.and.Hunting.Channel.hu"],
    "Discovery Channel (Hungary)": ["Discovery.Channel.hu"],
    "FEM3": ["FEM3.cz", "TV2.Klub.hu"],
    "Izaura TV (1080p)": ["Izaura.TV.hu"],
    "Jocky TV": ["Jocky.TV.hu"],
    "Life TV (Hungary)": ["LifeTv.hu"],
    "M2 (Hungary) (1080p)": ["m2.HD.hu"],
    "Moziklub": ["Moziklub.hu"],
    "RTL Otthon": ["RTL.OTTHON.hu"],
    "Sorozatklub": ["SorozatKlub.hu"],
    "Spektrum Home (Hungary)": ["Spektrum.Home.hu"],
    "Ozone TV": ["OzoneTv.hu"],
    "TV Paprika (Hungary)": ["TV.Paprika.hu"],
    "Apostol TV (576p)": ["Apostol.TV.hu"],
    "EWTN/Bonum TV": ["Bonum.TV.hu"],
    "Muzsika TV": ["Muzsika.TV.hu"],
    "Slager TV": ["Sláger.TV.hu"],
    "Duna": ["Duna.TV.hu"],
    "Duna World": ["Duna.World.hu"],
    "Galaxy4": ["Galaxy4.hu"],
    "TelePaks (396p)": ["Telepaks.hu"],
    "HGTV (Hungary)": ["HGTV.hu"],
    "TLC (Hungary)": ["TLC.hu"],
}

CZ1_KEEP_IDS = {"FEM3.cz", "Filmbox+.one.(hu).cz"}

XMLTV_TS_RE = re.compile(r"^(\d{14})(?:\s*([+-]\d{4}))?$")
PAREN_RE = re.compile(r"\([^)]*\)|\[[^\]]*\]")
NOISE_WORDS_RE = re.compile(
    r"\b(hungary|magyar|hu|hd|sd|uhd|4k|fhd|czech republic|czechia|united states|europe)\b"
)


def norm_name(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii").lower()
    s = PAREN_RE.sub(" ", s)
    s = re.sub(r"[^a-z0-9+]+", " ", s).strip()
    return re.sub(r"\s+", " ", s)


def parse_xmltv_time(raw: str) -> dt.datetime | None:
    m = XMLTV_TS_RE.match((raw or "").strip())
    if not m:
        return None
    naive = dt.datetime.strptime(m.group(1), "%Y%m%d%H%M%S")
    tz_str = m.group(2)
    if tz_str:
        sign = 1 if tz_str[0] == "+" else -1
        hours = int(tz_str[1:3])
        mins = int(tz_str[3:5])
        tz = dt.timezone(dt.timedelta(hours=hours, minutes=mins) * sign)
        return naive.replace(tzinfo=tz).astimezone(TZ_BUDAPEST)
    return naive.replace(tzinfo=TZ_BUDAPEST)


def clean_text(s: str | None, max_len: int = 0) -> str:
    if not s:
        return ""
    s = re.sub(r"\s+", " ", s).strip()
    if max_len and len(s) > max_len:
        cut = s[: max_len - 1].rsplit(" ", 1)[0]
        if len(cut) < max_len // 2:
            cut = s[: max_len - 1]
        s = cut.rstrip(" ,;:-") + "…"
    return s


def fetch_xmltv(url: str, allow_ids: set[str] | None = None) -> tuple[dict[str, list[str]], dict[str, list[dict]]]:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = resp.read()
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as gz:
        tree = ET.parse(gz)
    root = tree.getroot()

    names_by_id: dict[str, list[str]] = {}
    for ch in root.findall("channel"):
        cid = ch.attrib.get("id", "").strip()
        if not cid or (allow_ids is not None and cid not in allow_ids):
            continue
        dns = [clean_text(dn.text) for dn in ch.findall("display-name") if dn.text and dn.text.strip()]
        names_by_id[cid] = dns

    progs_by_id: dict[str, list[dict]] = defaultdict(list)
    now_bp = dt.datetime.now(TZ_BUDAPEST)
    window_start = now_bp.replace(hour=0, minute=0, second=0, microsecond=0)
    window_end = window_start + dt.timedelta(days=2)

    for p in root.findall("programme"):
        cid = p.attrib.get("channel", "").strip()
        if not cid or (allow_ids is not None and cid not in allow_ids):
            continue
        start_dt = parse_xmltv_time(p.attrib.get("start", ""))
        stop_dt = parse_xmltv_time(p.attrib.get("stop", ""))
        if not start_dt or not stop_dt or stop_dt <= start_dt:
            continue
        # Keep programmes covering today (including shows that started yesterday before midnight) + next 2 days
        if stop_dt <= window_start or start_dt >= window_end:
            continue
        title = clean_text(p.findtext("title"))
        if not title:
            continue
        desc = clean_text(p.findtext("desc"), max_len=240)
        entry: dict[str, str] = {
            "start": start_dt.strftime("%H:%M"),
            "stop": stop_dt.strftime("%H:%M"),
            "start_raw": start_dt.strftime("%Y%m%d%H%M%S %z"),
            "stop_raw": stop_dt.strftime("%Y%m%d%H%M%S %z"),
            "title": title,
        }
        if desc:
            entry["desc"] = desc
        progs_by_id[cid].append(entry)

    for cid in progs_by_id:
        progs_by_id[cid].sort(key=lambda x: x["start_raw"])

    return names_by_id, progs_by_id


def build_epg() -> dict[str, list[dict]]:
    with open(CHANNELS_PATH, encoding="utf-8") as fh:
        channels = json.load(fh)

    print(f"Letöltés: {HU1_URL}")
    hu_names, hu_progs = fetch_xmltv(HU1_URL)
    print(f"  HU1: {len(hu_progs)} aktív csatorna")

    all_progs: dict[str, list[dict]] = dict(hu_progs)

    try:
        print(f"Letöltés: {CZ1_URL} (csak {sorted(CZ1_KEEP_IDS)})")
        _, cz_progs = fetch_xmltv(CZ1_URL, allow_ids=CZ1_KEEP_IDS)
        for cid, plist in cz_progs.items():
            if plist:
                all_progs[cid] = plist
        print(f"  CZ1 kiegészítés: { {k: len(v) for k, v in cz_progs.items()} }")
    except Exception as exc:
        print(f"  CZ1 figyelmeztetés (kihagyva): {exc}", file=sys.stderr)

    # Normalized exact index for automatic matching of future channels in channels.json
    norm_index: dict[str, str] = {}
    for cid, dns in hu_names.items():
        if not all_progs.get(cid):
            continue
        base_id = cid.rsplit(".", 1)[0].replace(".", " ")
        for cand in [base_id] + dns:
            k = norm_name(cand)
            if k:
                norm_index.setdefault(k, cid)
            k2 = re.sub(r"\s+", " ", NOISE_WORDS_RE.sub("", k)).strip()
            if k2:
                norm_index.setdefault(k2, cid)

    epg_out: dict[str, list[dict]] = {}
    for ch in channels:
        cname = ch["name"]
        chosen_id = None

        for cand_id in EXPLICIT_MAP.get(cname, []):
            if all_progs.get(cand_id):
                chosen_id = cand_id
                break

        if not chosen_id:
            n = norm_name(cname)
            n2 = re.sub(r"\s+", " ", NOISE_WORDS_RE.sub("", n)).strip()
            chosen_id = norm_index.get(n) or norm_index.get(n2)

        if chosen_id and all_progs.get(chosen_id):
            epg_out[cname] = all_progs[chosen_id]

    return epg_out


def main() -> int:
    epg = build_epg()
    total_progs = sum(len(v) for v in epg.values())
    print(f"Eredmény: {len(epg)} csatorna, {total_progs} műsorbejegyzés")

    if len(epg) < 40 or total_progs < 500:
        print("HIBA: túl kevés EPG adat érkezett, a meglévő public/epg.json változatlan marad.", file=sys.stderr)
        return 1

    with open(EPG_PATH, "w", encoding="utf-8") as fh:
        json.dump(epg, fh, ensure_ascii=False, separators=(",", ":"))

    size_kb = os.path.getsize(EPG_PATH) / 1024
    print(f"Mentve: {EPG_PATH} ({size_kb:.1f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
