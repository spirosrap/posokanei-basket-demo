import copy
import importlib.util
import json
from html import escape
import csv
import runpy
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

script = Path(__file__).with_name("verify-price-ties.py")
api = runpy.run_path(str(script))
now = datetime.now(timezone.utc)
with (script.parents[1] / "config/verified-retailer-matches.csv").open(newline="") as f:
    yoghurt = next(m for m in csv.DictReader(f) if (m["retailer"], m["sku"]) == ("halkiadakis", "19831"))


class TestStorefrontTie(unittest.TestCase):
    def setUp(self):
        self.row = dict(id=yoghurt["product_id"], name=yoghurt["catalogue_name"], previous_name=yoghurt["catalogue_name"],
                        unit="kg", quantity=.19, previous_price=3.10, incoming_price=3.18, retailer="halkiadakis")
        self.records = [dict(branch=b, name=yoghurt["source_name"], sku=yoghurt["sku"],
                             manufacturer=yoghurt["manufacturer"], source_url=yoghurt["source_url"], price="3.18€",
                             unit_price="5.58€/κιλό", labels=["Χωρίς Λακτόζη"], text="Προσθήκη",
                             observed_at=now.isoformat()) for b in api["BRANCHES"]["halkiadakis"]]

    def verify(self, records):
        return api["verify"](yoghurt, self.row, records, now - timedelta(seconds=1), now)

    def test_verified_pack_is_whole_three_pack(self):
        result = self.verify(self.records)
        self.assertEqual(result["price_cents"], 318)
        self.assertEqual(result["unit_price"], 5.58)
        self.assertEqual(result["observation"]["pack_quantity"], .57)
        self.assertEqual(len(result["observation"]["branch_checks"]), 2)

    def test_wrong_sku_pack_promo_or_replayed_evidence_cannot_resolve(self):
        for changed in (dict(name="Complet 1 x 190 gr"), dict(price="3.19€"), dict(unit_price="16.74€/κιλό"),
                        dict(sku="19832"), dict(source_url="https://example.org"), dict(labels=["2+1"]),
                        dict(text="Μόνο με την κάρτα"), dict(observed_at=(now-timedelta(minutes=5)).isoformat())):
            records = copy.deepcopy(self.records)
            records[-1].update(changed)
            with self.subTest(changed=changed):
                self.assertIsNone(self.verify(records))
        self.assertIsNone(self.verify(self.records[:1]))
        self.assertIsNone(self.verify(self.records[:1]*2))

    def test_different_valid_store_prices_and_disagreeing_pack_counts_are_held(self):
        second_store = dict(self.records[1], price="3.42€", unit_price="6.00€/κιλό")
        self.assertIsNone(self.verify([self.records[0], second_store]))
        self.assertIsNone(api["pack_quantity"](dict(yoghurt, source_name="Complet 2 x 190 gr")))

    def test_unknown_pack_or_changed_catalogue_identity_never_uses_reviewed_url(self):
        rows = [dict(self.row, id="different-id"), dict(self.row, name="single pack"), dict(self.row, quantity=.38)]
        answers = api["resolve"](rows, fetch=lambda *_: self.fail("Unexpected storefront request"))
        self.assertEqual([a["reason"] for a in answers], ["no_reviewed_pack", "identity_changed", "identity_changed"])


class AdditionalRetailers(unittest.TestCase):
    def setUp(self):
        from retailer_pack_checks import ORIGINS
        self.sites = ORIGINS
        self.now = datetime.now(timezone.utc)
        self.start = self.now - timedelta(seconds=1)
        self.m = dict(sku="123", source_name="Brand Rice 2x250g", catalogue_name="Brand Rice 2x250g",
                      unit="kg", quantity="0.5")
        self.row = dict(id="pack", brand="Brand", unique_name=True, name=self.m["catalogue_name"], incoming_price=2)

    def evaluate(self, shop, **changes):
        campaign = shop in {"lidl", "synka"}
        m = dict(self.m, source_url=self.sites[shop] + "/product")
        record = dict(name=m["source_name"], source_url=m["source_url"], sku=m["sku"], price="2,00€",
                      observed_at=self.now.isoformat(), availability="in_stock", terms="", unit_price="4,00€/κιλ",
                      structured_amount="2.00")
        if campaign:
            record.update(price_cents=200, source_product_id=f"pf1:{shop}:_:123", retailer=shop,
                          currency="EUR", manufacturer="Brand", availability="unknown", kind="in_store_promotion",
                          valid_until=(self.now + timedelta(days=1)).isoformat())
        record.update(changes)
        return api["verified_offer"](shop, m, self.row, [record], self.start, self.now)

    def test_each_retailer_requires_fresh_corroboration_and_exact_selling_pack(self):
        for shop in self.sites:
            with self.subTest(shop=shop):
                offer = self.evaluate(shop)
                self.assertEqual((offer["price_cents"], offer["unit_price"]), (200, 4))
                self.assertIsNone(self.evaluate(shop, observed_at=(self.start-timedelta(seconds=1)).isoformat()))
                self.assertIsNone(self.evaluate(shop, price_cents=201))
                self.assertIsNone(self.evaluate(shop, name="Brand Rice 500g"))
                self.assertIsNone(self.evaluate(shop, terms="Μόνο με την κάρτα"))
                self.assertIsNone(self.evaluate(shop, source_url="https://unrelated.example/product"))

    def test_current_public_campaign_cannot_confirm_an_expired_or_ambiguous_pack(self):
        for shop in ("lidl", "synka"):
            self.assertIsNone(self.evaluate(shop, valid_until=self.now.isoformat()))
            self.assertIsNone(self.evaluate(shop, manufacturer="Other"))
            self.row["unique_name"] = False
            self.assertIsNone(self.evaluate(shop))
            self.row["unique_name"] = True
        self.assertIsNone(self.evaluate("mymarket", structured_amount=1))
        self.assertIsNone(self.evaluate("mymarket", valid_through="2020-01-01"))
        self.assertIsNone(self.evaluate("masoutis", unit_price="8,00€/κιλ"))
        self.assertIsNone(self.evaluate("bazaar", unit_price="4,00€/λιτ"))
        self.assertIsNone(self.evaluate("sklavenitis", availability="out_of_stock"))

    def test_unmapped_pack_can_only_use_its_own_unique_full_name_and_detail_page(self):
        m = dict(self.m)
        del m["sku"]
        shop = "galaxias"
        r = dict(discovered_for="pack", name="Brand Rice 2x250gr", source_url=self.sites[shop]+"/product/123",
                 sku="123", availability="unknown", terms="", price="2,00€", observed_at=self.now.isoformat())
        def check(records):
            return api["verified_offer"](shop, m, self.row, records, self.start, self.now)
        self.assertEqual(check([r])["sku"], "123")
        for records in ([r, r], [dict(r, discovered_for="other")], [dict(r, name="Brand Rice Brown 2x250gr")]):
            self.assertIsNone(check(records))
        self.row["unique_name"] = False
        self.assertIsNone(check([r]))

    def test_discovered_sku_already_reviewed_for_another_id_is_held(self):
        with (script.parents[1] / "config/verified-price-tie-matches.csv").open(newline="") as f:
            known = next(m for m in csv.DictReader(f) if m["retailer"] == "galaxias")
        row = dict(self.row, retailer="galaxias", previous_name=self.row["name"], quantity=0.5, unit="kg")
        def fetch(*_):
            return [dict(discovered_for=row["id"], name=row["name"], sku=known["sku"], source_url=known["source_url"],
                         availability="unknown", price="2.00€", observed_at=datetime.now(timezone.utc).isoformat())]
        answer, = api["resolve"]([row], fetch_extra=fetch)
        self.assertEqual(answer["reason"], "storefront_unconfirmed")

    @unittest.skipUnless(importlib.util.find_spec("pricefeed"), "retailer collector is not installed")
    def test_sklavenitis_visible_selection_matches_one_item_and_excludes_weighted_prices(self):
        from retailer_pack_checks import read_sklavenitis
        url = self.sites["sklavenitis"] + "/rice/"
        m = dict(self.m, source_url=url)
        def html(step, phrase):
            product = dict(sku="123456", unitDisplay="τεμ.", step=step, notBuyable=False, stock={"available": 8})
            event = dict(event="view_item", ecommerce=dict(currency="EUR", items=[
                dict(item_id="123456", item_name=m["source_name"], price=2)]))
            return (f'<div data-plugin-product="{escape(json.dumps(product))}">'
                    f'<div class="price" data-price="2,00">2,00 €<span>/τεμ.</span></div>{phrase}</div>'
                    f'<script>window.dataLayer.push({json.dumps(event)})</script>').encode()
        def observe(step, phrase=""):
            return read_sklavenitis([m], get=lambda _: html(step, phrase))
        m["sku"] = "123456"
        records = observe(1)
        def verify(items):
            return api["verified_offer"]("sklavenitis", m, self.row, items, self.start, datetime.now(timezone.utc))
        self.assertEqual(verify(records)["price_cents"], 200)
        self.assertIsNone(verify(observe(1, "Με την κάρτα")))
        self.assertEqual(observe(2), [])

    def test_batches_preserve_other_retailers_when_one_source_fails(self):
        with (script.parents[1] / "config/verified-price-tie-matches.csv").open(newline="") as f:
            matches = {m["retailer"]: m for m in csv.DictReader(f) if m["retailer"] in {"bazaar", "sklavenitis"}}
        rows = [dict(id=m["product_id"], retailer=k, name=m["catalogue_name"], previous_name=m["catalogue_name"],
                     unit=m["unit"], quantity=float(m["quantity"]), incoming_price=2) for k,m in matches.items()]
        called = set()
        def fetch(shop, batch):
            called.add(shop)
            if shop == "sklavenitis":
                raise RuntimeError("source unavailable")
            return [dict(site_wide=True, reason="retailer_access_restricted")]
        answers = api["resolve"](rows, fetch_extra=fetch)
        self.assertEqual(called, set(matches))
        self.assertEqual([a["reason"] for a in answers], ["retailer_access_restricted", "storefront_unavailable"])


if __name__ == "__main__":
    unittest.main()
