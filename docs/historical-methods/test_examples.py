"""Run with Python 3.10 or newer. All products, retailers and observations here are invented."""

import unittest
from dataclasses import dataclass

from ab_one_pack import _one_pack_price


def audit_pages(pages, expected_products):
    """Count distinct products and priced offers in one category of synthetic Greek offers."""
    products = set()
    offers = set()
    for expected_page, (page_number, rows) in enumerate(pages, start=1):
        if page_number != expected_page:
            raise ValueError("Missing or repeated page")
        for product, prices in rows:
            if not product or product in products:
                raise ValueError("Missing or repeated product ID")
            products.add(product)
            if not prices:
                raise ValueError("Product has no priced offers")
            for retailer, cents in prices:
                key = (product, retailer)
                if not retailer or type(cents) is not int or cents <= 0 or key in offers:
                    raise ValueError("Invalid or repeated retailer offer")
                offers.add(key)
    if len(products) != expected_products:
        raise ValueError("Category total differs from the distinct product count")
    return len(products), len(offers)


@dataclass(frozen=True)
class Pack:
    retailer: str
    sku: str
    pieces: int
    grams_per_piece: int


def confirmed_branch_price(expected_pack, required_branches, observations):
    """Illustrate the two-branch check for a price dispute, using one-pack prices in cents."""
    prices = {}
    for branch, pack, cents in observations:
        if pack != expected_pack or branch in prices or type(cents) is not int or cents <= 0:
            return None
        prices[branch] = cents
    if len(required_branches) < 2 or prices.keys() != required_branches or len(set(prices.values())) != 1:
        return None
    return next(iter(prices.values()))


class BrowserPageAudit(unittest.TestCase):
    def test_count_products_separately_from_retailer_offers(self):
        pages = [(1, [("apple-demo", [("shop-a", 321), ("shop-b", 315)])]),
                 (2, [("pear-demo", [("shop-a", 278)])])]
        self.assertEqual(audit_pages(pages, expected_products=2), (2, 3))

    def test_duplicate_missing_and_unpriced_cases(self):
        apple = ("apple-demo", [("shop-a", 321)])
        for pages, count in [
            ([(1, [apple]), (2, [apple])], 2),
            ([(1, [apple]), (1, [("pear-demo", [("shop-b", 278)])])], 2),
            ([(1, [apple]), (3, [("pear-demo", [("shop-b", 278)])])], 2),
            ([(1, [apple])], 2),
            ([(1, [("pear-demo", [])])], 1),
            ([(1, [("pear-demo", [("shop-b", 278), ("shop-b", 289)])])], 1),
        ]:
            with self.subTest(pages=pages), self.assertRaises(ValueError):
                audit_pages(pages, count)


class DisputedPackPrice(unittest.TestCase):
    def test_equal_source_dates_leave_the_price_dispute_open(self):
        previous = ("2000-01-10", 495)
        incoming = ("2000-01-10", 420)
        self.assertEqual(previous[0], incoming[0])
        self.assertNotEqual(previous[1], incoming[1])
        pack = Pack("shop-a", "demo-oats", 2, 250)
        single_bag = Pack("shop-a", "demo-oats", 1, 500)
        branches = {"north", "south"}
        north = ("north", pack, 420)
        cases = [
            ([north, ("south", pack, 420)], 420),
            ([north, ("south", single_bag, 420)], None),
            ([north, ("south", pack, 495)], None),
            ([north, north], None),
            ([north], None),
        ]
        for observations, expected in cases:
            with self.subTest(observations=observations):
                self.assertEqual(confirmed_branch_price(pack, branches, observations), expected)


class PricePayableForOnePack(unittest.TestCase):
    def test_public_member_multibuy_expired_and_unclear_terms(self):
        price = {"value": 8, "showStrikethroughPrice": True, "discountedPriceFormatted": "€6,00"}
        terms = {"promotionTypeCode": "BuyXGetPercentageOffAllProductsPromotion",
                 "redemptionLevel": "MASS", "qualifyingCount": 1, "toDisplay": True,
                 "percentageDiscount": 25, "fromDate": "10/01/00", "toDate": "12/01/00"}
        observed = "2000-01-10T12:00:00+00:00"
        for change, expected in [
            ({}, 600),
            ({"redemptionLevel": "MEMBER"}, 800),
            ({"qualifyingCount": 3}, 800),
            ({"toDate": "09/01/00"}, 800),
            ({"percentageDiscount": 10}, None),
            ({"restrictionType": "COUPON"}, None),
        ]:
            with self.subTest(change=change):
                self.assertEqual(_one_pack_price(price, [terms | change], observed), expected)
        self.assertIsNone(_one_pack_price(price, [], observed))


if __name__ == "__main__":
    unittest.main()
