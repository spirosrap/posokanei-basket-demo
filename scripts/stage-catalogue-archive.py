"""Queue one verbatim PosoKanei catalogue per Athens calendar day for publication."""
import argparse
from datetime import datetime
import gzip
import json
import os
from pathlib import Path
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo


def stage(snapshot, spool):
    opener = gzip.open if snapshot.suffix == ".gz" else open
    with opener(snapshot, "rb") as source:
        raw = source.read()
    data = json.loads(raw)
    stamp = datetime.fromisoformat(data["generated_at"].replace("Z", "+00:00"))
    if data.get("partial_refresh"):
        return
    if stamp.tzinfo is None or data["source"] != "https://api.posokanei.gov.gr":
        raise ValueError("Expected a timestamped direct PosoKanei catalogue")
    ids = [product["id"] for product in data["products"]]
    if len(ids) < 1000 or len(set(ids)) != len(ids) or not data["retailers"] or not data["categories"]:
        raise ValueError("Expected a full catalogue with unique product IDs")

    day = stamp.astimezone(ZoneInfo("Europe/Athens")).date().isoformat()
    name = f"posokanei-{day}.zip"
    pending = spool / "pending"
    pending.mkdir(parents=True, exist_ok=True)
    if (spool / "published" / name).exists() or (pending / name).exists():
        return
    with tempfile.NamedTemporaryFile(dir=pending) as temp:
        with ZipFile(temp, "w", ZIP_DEFLATED, compresslevel=9) as archive:
            archive.writestr(f"posokanei-{day}.json", raw)
        temp.flush()
        try:
            os.link(temp.name, pending / name)
        except FileExistsError:
            return
    print(f"Queued catalogue for {day}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spool", type=Path)
    parser.add_argument("snapshots", nargs="+", type=Path)
    args = parser.parse_args()
    for snapshot in args.snapshots:
        stage(snapshot, args.spool)
