"""Regression checks for joining a direct retailer quote onto a published offer."""
import copy
import runpy
import unittest
from datetime import datetime, timezone
from pathlib import Path

module = runpy.run_path(str(Path(__file__).with_name("verified-retailer-refresh.py")))
now = datetime(2026, 12, 4, 15, 0, tzinfo=timezone.utc)
full = "2026-12-04T12:00:00Z"
observed = "2026-12-04T14:45:00Z"


class TestVerifiedRetailers(unittest.TestCase):
    def setUp(self):
        self.match = dict(retailer="ab", sku="10001", product_id="first", catalogue_name="Rice 500g",
                          unit="kg", quantity="0.5", source_name="Rice 500g", manufacturer="Co", gtin="",
                          price_unit="Κομμάτι", source_url="https://www.ab.gr/rice/p/10001", context="anonymous_default")
        self.quote = dict(sku="10001", name="Rice 500g", manufacturer="Co", gtin=None, available=1,
                          source_url=self.match["source_url"], currency="EUR", price_cents=210,
                          price_unit="Κομμάτι", context="anonymous_default", observed_at=observed)
        self.offer = dict(retailer="ab_vasilopoulos", country="GR", price=2.1, price_normalized=4.2, last_updated=full)
        self.other = dict(retailer="other", country="GR", price=2.5, price_normalized=5, last_updated=full)
        self.baseline = {"generated_at": full, "products": [{"id": "first", "name": "Rice 500g", "unit": "kg",
            "unit_quantity": 0.5, "retailer_prices": [self.offer, self.other], "price_stats": {"retailer_count": 2}}]}
        self.checks = [dict(sku="10001", source_url=self.quote["source_url"], name="Rice 500g", manufacturer="Co",
                            price_cents=199, branch=branch, observed_at=observed) for branch in sorted(module["BRANCHES"])]

    def merge(self, checks=()):
        source = {(self.match["retailer"], self.match["sku"]): self.quote}
        baseline = copy.deepcopy(self.baseline)
        rows = module["eligible"](baseline, [self.match], source, now)
        return module["merge"](baseline, rows, checks, now)

    def test_recheck_preserves_other_offers_and_full_timestamp(self):
        result = self.merge()
        self.assertEqual(result["partial_refresh"]["last_full_refresh_at"], full)
        self.assertEqual(result["partial_refresh"]["changed_prices"], 0)
        self.assertEqual(result["products"][0]["retailer_prices"][1], self.other)
        self.assertEqual(result["products"][0]["price_stats"], {"retailer_count": 2})
        self.baseline = result
        later = datetime(2026, 12, 4, 15, 1, tzinfo=timezone.utc)
        rows = module["eligible"](result, [self.match], {("ab", "10001"): self.quote}, later)
        self.assertEqual(rows, [])

    def test_price_difference_requires_two_recent_concordant_pickup_stores(self):
        self.quote["price_cents"] = 199
        for checks in ([], self.checks[:1], [self.checks[0]] * 2,
                       [*self.checks[:2], dict(self.checks[2], price_cents=205)],
                       [dict(c, observed_at=full) for c in self.checks]):
            self.assertIsNone(self.merge(checks))
        result = self.merge(self.checks)
        self.assertEqual(result["partial_refresh"]["changed_prices"], 1)
        product = result["products"][0]
        self.assertEqual(product["retailer_prices"][0]["price_normalized"], 3.98)
        self.assertEqual(product["price_stats"]["max_price"], 2.5)
        self.assertEqual(product["retailer_prices"][1], self.other)

    def test_mismatch_out_of_stock_replay_and_staleness_are_ineligible(self):
        initial = self.quote
        for patch in ({"name": "Rice 1kg"}, {"available": 0}, {"currency": "GBP"},
                      {"observed_at": "2026-12-04T13:10:00Z"}, {"observed_at": "2026-12-04T15:01:00Z"},
                      {"source_url": "https://example.com"}, {"context": "members"}, {"price_cents": 0}):
            self.quote = dict(initial, **patch)
            self.assertIsNone(self.merge(), msg=str(patch))
        self.quote = initial
        self.baseline["products"][0]["unit_quantity"] = None
        self.assertIsNone(self.merge())

    def test_quote_without_gtin_only_matches_a_review_without_gtin(self):
        del self.quote["gtin"]
        self.assertIsNotNone(self.merge())
        self.match["gtin"] = "04006381333931"
        self.assertIsNone(self.merge())

    def test_conflicting_coffee_remains_separate(self):
        self.match.update(retailer="halkiadakis", sku="759")
        self.offer["retailer"] = "halkiadakis"
        self.assertIsNone(self.merge())


if __name__ == "__main__":
    unittest.main()
